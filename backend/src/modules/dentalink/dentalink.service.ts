import { z } from 'zod';
import { env } from '../../config/env.js';
import { pool, queryOne, withTransaction } from '../../db/pool.js';
import { decrypt } from '../../lib/crypto.js';
import { badRequest, conflict, notFound, unprocessable } from '../../lib/errors.js';
import { enqueue, PermanentJobError, registerJobHandler, runJobNow } from '../../jobs/queue.js';
import { emitLeadUpdated } from '../../realtime/io.js';
import { audit } from '../audit/audit.service.js';
import type { Actor } from '../auth/types.js';
import { changeLeadStatus, getLead, RUT_AAD, type LeadRow } from '../leads/leads.service.js';
import { notifyUsers } from '../notifications/notifications.service.js';
import { DentalinkError, getDentalinkClient, type DentalinkOptions } from './dentalink.client.js';

/** Derivación de paciente y cita a Dentalink (RF5, HU09). */

export const appointmentSchema = z.object({
  nombre: z.string().trim().min(1).max(60),
  apellidos: z.string().trim().min(1).max(80),
  fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Formato AAAA-MM-DD'),
  horaInicio: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Formato HH:MM'),
  duracion: z.coerce.number().int().min(10).max(240),
  idDentista: z.coerce.number().int().positive(),
  idSucursal: z.coerce.number().int().positive(),
  idSillon: z.coerce.number().int().positive(),
  comentario: z.string().trim().max(300).optional(),
});
export type AppointmentInput = z.infer<typeof appointmentSchema>;

const JOB_TYPE = 'dentalink.sync';

/** Correo del usuario que solicitó la derivación, para que la auditoría del trabajo en segundo plano sea legible. */
async function requesterEmail(userId: string | null): Promise<string | null> {
  if (!userId) return null;
  return (await queryOne<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [userId]))?.email ?? null;
}

let cachedOptions: { at: number; data: DentalinkOptions } | null = null;
export async function getDentalinkOptions() {
  if (!cachedOptions || Date.now() - cachedOptions.at > 10 * 60_000) {
    cachedOptions = { at: Date.now(), data: await getDentalinkClient().listOptions() };
  }
  return {
    ...cachedOptions.data,
    mode: env.DENTALINK_MODE,
    defaults: {
      branchId: env.DENTALINK_DEFAULT_SUCURSAL_ID ?? cachedOptions.data.branches[0]?.id ?? null,
      chairId: env.DENTALINK_DEFAULT_SILLON_ID ?? cachedOptions.data.chairs[0]?.id ?? null,
      duration: env.DENTALINK_DEFAULT_DURACION,
    },
  };
}

export async function requestDentalinkSync(leadId: string, input: AppointmentInput, actor: Actor): Promise<LeadRow> {
  const lead = await getLead(leadId);
  if (lead.anonymized_at) throw notFound('Lead no encontrado');
  if (lead.dentalink_appointment_id) throw conflict('Este lead ya tiene una cita creada en Dentalink.', 'ALREADY_SYNCED');
  if (lead.dentalink_status === 'pendiente') throw conflict('Ya hay una derivación en curso para este lead.', 'SYNC_IN_PROGRESS');
  if (!lead.consent_at) {
    throw unprocessable('El paciente aún no acepta la política de privacidad. Envíale el formulario seguro.', 'CONSENT_REQUIRED');
  }
  if (!lead.rut_enc) throw unprocessable('Falta el RUT del paciente (se obtiene en el formulario seguro).', 'RUT_REQUIRED');

  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date());
  if (input.fecha < today) throw badRequest('La fecha de la cita no puede estar en el pasado.', 'PAST_DATE');

  const jobId = await withTransaction(async (db) => {
    await db.query(`UPDATE leads SET dentalink_status = 'pendiente', dentalink_error = NULL WHERE id = $1`, [leadId]);
    const id = await enqueue(JOB_TYPE, { leadId, input, requestedBy: actor.userId }, { maxAttempts: 5 }, db);
    await audit(
      {
        action: 'dentalink.requested',
        entityType: 'lead',
        entityId: leadId,
        metadata: { fecha: input.fecha, dentista: input.idDentista },
        userId: actor.userId,
        userEmail: actor.email,
        ip: actor.ip,
        userAgent: actor.userAgent,
      },
      db,
    );
    return id;
  });
  // Se intenta de inmediato para dar respuesta en pantalla; si falla, la cola reintenta.
  await runJobNow(jobId);
  return getLead(leadId);
}

async function runSync(payload: Record<string, unknown>): Promise<void> {
  const leadId = payload.leadId as string;
  const input = appointmentSchema.parse(payload.input);
  const requestedBy = (payload.requestedBy as string | null) ?? null;

  const lead = await queryOne<LeadRow>(`SELECT * FROM leads WHERE id = $1`, [leadId]);
  if (!lead || lead.anonymized_at) throw new PermanentJobError('El lead ya no existe o fue anonimizado.');
  if (lead.dentalink_appointment_id) return;
  if (!lead.rut_enc || !lead.consent_at) throw new PermanentJobError('El lead no tiene RUT o consentimiento.');

  const client = getDentalinkClient();
  const rut = decrypt(lead.rut_enc, RUT_AAD);
  try {
    let patientId = lead.dentalink_patient_id;
    if (!patientId) {
      const found = await client.findPatientByRut(rut);
      patientId = String(
        found?.id ??
          (
            await client.createPatient({
              nombre: input.nombre,
              apellidos: input.apellidos,
              rut,
              email: lead.email,
              celular: lead.phone,
            })
          ).id,
      );
      // Se guarda de inmediato: si la cita falla, el reintento reutiliza el paciente (sin duplicados).
      await pool.query(`UPDATE leads SET dentalink_patient_id = $2 WHERE id = $1`, [leadId, patientId]);
    }
    const appointment = await client.createAppointment({
      id_paciente: Number(patientId),
      id_dentista: input.idDentista,
      id_sucursal: input.idSucursal,
      id_sillon: input.idSillon,
      id_estado: env.DENTALINK_DEFAULT_ESTADO_ID,
      fecha: input.fecha,
      hora_inicio: input.horaInicio,
      duracion: input.duracion,
      comentario: input.comentario || `Derivado desde CRM Magnolia (${lead.channel}).`,
    });

    const updated = await withTransaction(async (db) => {
      await db.query(
        `UPDATE leads
            SET dentalink_appointment_id = $2, dentalink_status = 'sincronizado', dentalink_error = NULL,
                dentalink_synced_at = now(),
                appointment_at = ($3 || ' ' || $4)::timestamp AT TIME ZONE 'America/Santiago'
          WHERE id = $1`,
        [leadId, String(appointment.id), input.fecha, input.horaInicio],
      );
      const r = await changeLeadStatus(
        leadId,
        { status: 'cita_agendada', note: `Cita #${appointment.id} creada en Dentalink` },
        { userId: requestedBy, automatic: true },
        db,
      );
      await audit(
        { action: 'dentalink.synced', entityType: 'lead', entityId: leadId, userId: requestedBy, userEmail: await requesterEmail(requestedBy), metadata: { patientId, appointmentId: appointment.id } },
        db,
      );
      return r.lead;
    });
    emitLeadUpdated(updated);
    if (requestedBy) {
      await notifyUsers([requestedBy], {
        type: 'dentalink.synced',
        title: 'Cita creada en Dentalink',
        body: `${lead.full_name ?? 'Paciente'} · ${input.fecha} ${input.horaInicio}`,
        link: `/leads/${leadId}`,
      });
    }
  } catch (err) {
    if (err instanceof DentalinkError && !err.retryable) throw new PermanentJobError(err.message);
    throw err;
  }
}

registerJobHandler(JOB_TYPE, {
  run: runSync,
  async onFailure(payload, error, willRetry) {
    const leadId = payload.leadId as string;
    const message = willRetry ? `${error.message} — se reintentará automáticamente.` : error.message;
    await pool.query(`UPDATE leads SET dentalink_status = $2, dentalink_error = $3 WHERE id = $1`, [
      leadId,
      willRetry ? 'pendiente' : 'error',
      message.slice(0, 500),
    ]);
    const lead = await queryOne<{ id: string; status: string; full_name: string | null }>(
      `SELECT id, status, full_name FROM leads WHERE id = $1`,
      [leadId],
    );
    if (lead) emitLeadUpdated(lead);
    const requestedBy = payload.requestedBy as string | null;
    if (!willRetry && requestedBy && lead) {
      await notifyUsers([requestedBy], {
        type: 'dentalink.failed',
        title: 'No se pudo crear la cita en Dentalink',
        body: `${lead.full_name ?? 'Paciente'}: ${error.message}`.slice(0, 300),
        link: `/leads/${leadId}`,
      });
    }
    await audit({ action: willRetry ? 'dentalink.retry_scheduled' : 'dentalink.failed', entityType: 'lead', entityId: leadId, userId: requestedBy, userEmail: await requesterEmail(requestedBy) });
  },
});
