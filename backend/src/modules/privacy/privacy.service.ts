import { env } from '../../config/env.js';
import { query, queryOne, withTransaction, type Queryable } from '../../db/pool.js';
import { decrypt, sha256Hex } from '../../lib/crypto.js';
import { conflict, notFound } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { formatRut } from '../../lib/rut.js';
import { emitLeadUpdated } from '../../realtime/io.js';
import { audit } from '../audit/audit.service.js';
import type { Actor } from '../auth/types.js';
import { RUT_AAD, type LeadRow } from '../leads/leads.service.js';

/**
 * Derechos del titular (Ley 19.628 / 21.719): acceso y portabilidad (exportación),
 * supresión (anonimización) y oposición (no contactar). Política de retención:
 * leads "perdidos" se anonimizan tras RETENTION_LOST_LEAD_MONTHS meses.
 */

/** Exporta en JSON todos los datos que el CRM tiene sobre la persona. */
export async function exportLeadData(leadId: string) {
  const lead = await queryOne<LeadRow>(`SELECT * FROM leads WHERE id = $1`, [leadId]);
  if (!lead || lead.anonymized_at) throw notFound('Lead no encontrado');
  const [identities, messages, history, consents, followups] = await Promise.all([
    query(`SELECT channel, kind, external_id, display_name, created_at FROM contact_identities WHERE lead_id = $1`, [leadId]),
    query(
      `SELECT m.created_at, m.direction, m.channel, m.body, m.status
         FROM messages m JOIN conversations c ON c.id = m.conversation_id
        WHERE c.lead_id = $1 ORDER BY m.created_at`,
      [leadId],
    ),
    query(`SELECT changed_at, from_status, to_status, lost_reason FROM lead_status_history WHERE lead_id = $1 ORDER BY changed_at`, [leadId]),
    query(`SELECT accepted_at, policy_version, medium, revoked_at FROM consents WHERE lead_id = $1 ORDER BY accepted_at`, [leadId]),
    query(`SELECT due_at, note, status FROM followups WHERE lead_id = $1 ORDER BY due_at`, [leadId]),
  ]);
  return {
    generatedAt: new Date().toISOString(),
    controller: env.CLINIC_NAME,
    subject: {
      fullName: lead.full_name,
      phone: lead.phone,
      email: lead.email,
      rut: lead.rut_enc ? formatRut(decrypt(lead.rut_enc, RUT_AAD)) : null,
      channel: lead.channel,
      campaign: lead.campaign,
      inquiryReason: lead.inquiry_reason,
      status: lead.status,
      doNotContact: lead.do_not_contact,
      createdAt: lead.created_at,
      appointmentAt: lead.appointment_at,
      treatmentAmount: lead.treatment_amount,
      dentalinkPatientId: lead.dentalink_patient_id,
    },
    identities,
    messages,
    statusHistory: history,
    consents,
    followups,
  };
}

/**
 * Anonimiza un lead: elimina datos identificatorios y conversaciones, pero
 * conserva datos agregados (canal, campaña, estado, fechas) para las métricas.
 */
export async function anonymizeLead(leadId: string, db: Queryable): Promise<boolean> {
  const res = await db.query(
    `UPDATE leads
        SET full_name = NULL, phone = NULL, email = NULL, rut_enc = NULL, rut_hash = NULL, rut_hint = NULL,
            lost_note = NULL, source_detail = '{}'::jsonb, do_not_contact = true, assigned_to = NULL,
            anonymized_at = now()
      WHERE id = $1 AND anonymized_at IS NULL`,
    [leadId],
  );
  if (res.rowCount !== 1) return false;
  await db.query(`DELETE FROM contact_identities WHERE lead_id = $1`, [leadId]); // en cascada: conversaciones y mensajes
  await db.query(`DELETE FROM consent_requests WHERE lead_id = $1`, [leadId]);
  await db.query(`DELETE FROM followups WHERE lead_id = $1`, [leadId]);
  await db.query(`UPDATE lead_status_history SET note = NULL WHERE lead_id = $1`, [leadId]);
  // Se conserva la evidencia del consentimiento (versión y fecha), sin IP ni navegador.
  await db.query(`UPDATE consents SET ip = NULL, user_agent = NULL WHERE lead_id = $1`, [leadId]);
  return true;
}

export async function suppressLead(leadId: string, reason: string, actor: Actor): Promise<void> {
  const ok = await withTransaction(async (db) => {
    const done = await anonymizeLead(leadId, db);
    if (done) {
      await audit(
        { action: 'privacy.lead_anonymized', entityType: 'lead', entityId: leadId, metadata: { reason }, userId: actor.userId, userEmail: actor.email, ip: actor.ip, userAgent: actor.userAgent },
        db,
      );
    }
    return done;
  });
  if (!ok) throw conflict('El lead no existe o ya fue anonimizado.', 'ALREADY_ANONYMIZED');
  emitLeadUpdated({ id: leadId, status: 'perdido' });
}

/** Tarea programada de retención (política 2.8.2 del informe). */
export async function applyRetentionPolicy(): Promise<number> {
  const due = await query<{ id: string }>(
    `SELECT id FROM leads
      WHERE status = 'perdido' AND anonymized_at IS NULL
        AND status_changed_at < now() - make_interval(months => $1)
      LIMIT 500`,
    [env.RETENTION_LOST_LEAD_MONTHS],
  );
  let n = 0;
  for (const { id } of due) {
    await withTransaction(async (db) => {
      if (await anonymizeLead(id, db)) {
        await audit({ action: 'privacy.retention_anonymized', entityType: 'lead', entityId: id, metadata: { months: env.RETENTION_LOST_LEAD_MONTHS } }, db);
        n++;
      }
    });
  }
  if (n) logger.info({ n }, 'Leads anonimizados por política de retención');
  return n;
}

/** Purga auditoría antigua solo si AUDIT_RETENTION_MONTHS >= 12 está configurado (por defecto, nunca). */
export async function purgeOldAudit(): Promise<number> {
  if (!env.AUDIT_RETENTION_MONTHS) return 0;
  return withTransaction(async (db) => {
    await db.query(`SET LOCAL magnolia.audit_purge = 'on'`);
    const r = await db.query(`DELETE FROM audit_log WHERE occurred_at < now() - make_interval(months => $1)`, [
      env.AUDIT_RETENTION_MONTHS,
    ]);
    return r.rowCount ?? 0;
  });
}

export async function listPolicies() {
  return query(`SELECT version, title, body, is_current, published_at FROM privacy_policies ORDER BY published_at DESC`);
}

export async function publishPolicy(input: { version: string; title: string; body: string }, actor: Actor): Promise<void> {
  await withTransaction(async (db) => {
    const exists = await queryOne(`SELECT 1 FROM privacy_policies WHERE version = $1`, [input.version], db);
    if (exists) throw conflict('Ya existe una política con esa versión.', 'VERSION_EXISTS');
    await db.query(`UPDATE privacy_policies SET is_current = false WHERE is_current`);
    await db.query(
      `INSERT INTO privacy_policies (version, title, body, body_hash, is_current, published_by) VALUES ($1, $2, $3, $4, true, $5)`,
      [input.version, input.title, input.body, sha256Hex(input.body), actor.userId],
    );
    await audit({ action: 'privacy.policy_published', entityType: 'privacy_policy', entityId: input.version, userId: actor.userId, userEmail: actor.email, ip: actor.ip, userAgent: actor.userAgent }, db);
  });
}

