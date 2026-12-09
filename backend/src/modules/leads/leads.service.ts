import { pool, query, queryOne, withTransaction, type Queryable } from '../../db/pool.js';
import { blindIndex, encrypt } from '../../lib/crypto.js';
import { dayRangeConditions } from '../../lib/dateRange.js';
import { badRequest, notFound, unprocessable } from '../../lib/errors.js';
import { maskPhone, normalizePhone } from '../../lib/phone.js';
import { cleanRut, isValidRut, normalizeRut, rutHint } from '../../lib/rut.js';
import { emitLeadUpdated } from '../../realtime/io.js';
import type { Channel, InquiryReason, LeadStatus, LostReason } from './constants.js';

export const RUT_AAD = 'leads.rut';

export interface LeadRow {
  id: string;
  full_name: string | null;
  phone: string | null;
  email: string | null;
  rut_enc: string | null;
  rut_hash: string | null;
  rut_hint: string | null;
  channel: Channel;
  campaign: string | null;
  source_detail: Record<string, unknown>;
  inquiry_reason: InquiryReason | null;
  status: LeadStatus;
  lost_reason: LostReason | null;
  lost_note: string | null;
  status_changed_at: Date;
  assigned_to: string | null;
  assigned_to_name?: string | null;
  consent_at: Date | null;
  consent_version: string | null;
  do_not_contact: boolean;
  appointment_at: Date | null;
  treatment_amount: number | null;
  dentalink_patient_id: string | null;
  dentalink_appointment_id: string | null;
  dentalink_status: 'pendiente' | 'sincronizado' | 'error' | null;
  dentalink_error: string | null;
  dentalink_synced_at: Date | null;
  first_inbound_at: Date | null;
  first_response_at: Date | null;
  anonymized_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export const LEAD_SELECT = `
  SELECT l.*, u.full_name AS assigned_to_name
    FROM leads l
    LEFT JOIN users u ON u.id = l.assigned_to`;

/**
 * DTO público del lead. El RUT nunca se envía: solo una pista enmascarada.
 * Con `limited` (odontólogo) también se enmascaran teléfono y correo.
 */
export function toLeadDto(l: LeadRow, opts: { limited?: boolean } = {}) {
  const limited = opts.limited ?? false;
  return {
    id: l.id,
    fullName: l.full_name,
    phone: limited ? maskPhone(l.phone) : l.phone,
    email: limited && l.email ? l.email.replace(/^(.).*(@.*)$/, '$1•••$2') : l.email,
    rutHint: l.rut_hint,
    hasRut: Boolean(l.rut_enc),
    channel: l.channel,
    campaign: l.campaign,
    inquiryReason: l.inquiry_reason,
    status: l.status,
    lostReason: l.lost_reason,
    lostNote: limited ? null : l.lost_note,
    statusChangedAt: l.status_changed_at,
    assignedTo: l.assigned_to,
    assignedToName: l.assigned_to_name ?? null,
    consentAt: l.consent_at,
    consentVersion: l.consent_version,
    doNotContact: l.do_not_contact,
    appointmentAt: l.appointment_at,
    treatmentAmount: limited ? null : l.treatment_amount,
    dentalink: {
      status: l.dentalink_status,
      patientId: l.dentalink_patient_id,
      appointmentId: l.dentalink_appointment_id,
      error: l.dentalink_error,
      syncedAt: l.dentalink_synced_at,
    },
    firstInboundAt: l.first_inbound_at,
    firstResponseAt: l.first_response_at,
    anonymizedAt: l.anonymized_at,
    createdAt: l.created_at,
    updatedAt: l.updated_at,
  };
}
export type LeadDto = ReturnType<typeof toLeadDto>;

export async function getLead(id: string, db: Queryable = pool): Promise<LeadRow> {
  const lead = await queryOne<LeadRow>(`${LEAD_SELECT} WHERE l.id = $1`, [id], db);
  if (!lead) throw notFound('Lead no encontrado');
  return lead;
}

export interface LeadFilters {
  status?: LeadStatus;
  channel?: Channel;
  q?: string;
  assignedTo?: string;
  campaign?: string;
  /** Días "AAAA-MM-DD" (hora de Chile) sobre la fecha de ingreso del lead. */
  from?: string;
  to?: string;
  derivedOnly?: boolean;
  limit: number;
  offset: number;
}

function buildWhere(f: Omit<LeadFilters, 'limit' | 'offset'>) {
  const where: string[] = ['l.anonymized_at IS NULL'];
  const params: unknown[] = [];
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  if (f.derivedOnly) where.push(`l.status = 'cita_agendada'`);
  if (f.status) where.push(`l.status = ${p(f.status)}`);
  if (f.channel) where.push(`l.channel = ${p(f.channel)}`);
  if (f.assignedTo) where.push(`l.assigned_to = ${p(f.assignedTo)}`);
  if (f.campaign) where.push(`l.campaign = ${p(f.campaign)}`);
  where.push(...dayRangeConditions('l.created_at', f, p));
  if (f.q) {
    const q = f.q.trim();
    if (isValidRut(q) && /-/.test(q)) {
      // Búsqueda exacta por RUT a través del índice ciego (sin descifrar).
      where.push(`l.rut_hash = ${p(blindIndex(normalizeRut(q), 'rut'))}`);
    } else {
      const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const phone = normalizePhone(q);
      where.push(
        `(l.full_name ILIKE ${p(like)} OR l.email ILIKE ${p(like)} OR l.campaign ILIKE ${p(like)}` +
          (phone ? ` OR l.phone = ${p(phone)}` : '') +
          ')',
      );
    }
  }
  return { whereSql: `WHERE ${where.join(' AND ')}`, params };
}

export async function listLeads(f: LeadFilters) {
  const { whereSql, params } = buildWhere(f);
  const total = await queryOne<{ n: number }>(`SELECT count(*)::int AS n FROM leads l ${whereSql}`, params);
  const rows = await query<LeadRow>(
    `${LEAD_SELECT} ${whereSql} ORDER BY l.updated_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, f.limit, f.offset],
  );
  return { total: total?.n ?? 0, rows };
}

/** Tablero Kanban: últimos N leads por columna. */
export async function leadBoard(f: Omit<LeadFilters, 'limit' | 'offset' | 'status'>, perColumn = 100) {
  const { whereSql, params } = buildWhere(f);
  const rows = await query<LeadRow & { rn: number }>(
    `SELECT * FROM (
       SELECT l.*, u.full_name AS assigned_to_name,
              row_number() OVER (PARTITION BY l.status ORDER BY l.status_changed_at DESC) AS rn
         FROM leads l LEFT JOIN users u ON u.id = l.assigned_to
         ${whereSql}
     ) t WHERE rn <= $${params.length + 1}`,
    [...params, perColumn],
  );
  const counts = await query<{ status: LeadStatus; n: number }>(
    `SELECT l.status, count(*)::int AS n FROM leads l ${whereSql} GROUP BY l.status`,
    params,
  );
  return { rows, counts };
}

export interface StatusChange {
  status: LeadStatus;
  lostReason?: LostReason | null;
  note?: string | null;
}

/**
 * Cambia el estado registrando el historial con usuario y fecha (RF4, HU06).
 * Marcar "perdido" exige un motivo.
 */
export async function changeLeadStatus(
  leadId: string,
  change: StatusChange,
  actor: { userId: string | null; automatic?: boolean },
  db: Queryable,
): Promise<{ changed: boolean; lead: LeadRow }> {
  const current = await queryOne<LeadRow>(`SELECT * FROM leads WHERE id = $1 FOR UPDATE`, [leadId], db);
  if (!current) throw notFound('Lead no encontrado');
  if (current.anonymized_at) throw unprocessable('El lead fue anonimizado y no puede modificarse.', 'LEAD_ANONYMIZED');
  if (change.status === 'perdido' && !change.lostReason) {
    throw badRequest('Para marcar un lead como perdido debes indicar el motivo.', 'LOST_REASON_REQUIRED');
  }
  const sameStatus = current.status === change.status;
  if (sameStatus && (change.status !== 'perdido' || change.lostReason === current.lost_reason)) {
    return { changed: false, lead: current };
  }
  const lead = await queryOne<LeadRow>(
    `UPDATE leads
        SET status = $2,
            lost_reason = CASE WHEN $2 = 'perdido' THEN $3 ELSE NULL END,
            lost_note   = CASE WHEN $2 = 'perdido' THEN $4 ELSE NULL END,
            status_changed_at = now()
      WHERE id = $1 RETURNING *`,
    [leadId, change.status, change.lostReason ?? null, change.note ?? null],
    db,
  );
  await db.query(
    `INSERT INTO lead_status_history (lead_id, from_status, to_status, lost_reason, note, changed_by, automatic)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [leadId, current.status, change.status, change.lostReason ?? null, change.note ?? null, actor.userId, actor.automatic ?? false],
  );
  return { changed: true, lead: lead! };
}

export async function changeLeadStatusTx(
  leadId: string,
  change: StatusChange,
  actor: { userId: string | null; automatic?: boolean },
) {
  const result = await withTransaction((db) => changeLeadStatus(leadId, change, actor, db));
  if (result.changed) emitLeadUpdated(result.lead);
  return result;
}

export interface LeadPatch {
  fullName?: string | null;
  email?: string | null;
  phone?: string | null;
  campaign?: string | null;
  inquiryReason?: InquiryReason | null;
  assignedTo?: string | null;
  doNotContact?: boolean;
  treatmentAmount?: number | null;
}

export async function updateLead(leadId: string, patch: LeadPatch, db: Queryable): Promise<{ lead: LeadRow; fields: string[] }> {
  const map: Record<keyof LeadPatch, string> = {
    fullName: 'full_name',
    email: 'email',
    phone: 'phone',
    campaign: 'campaign',
    inquiryReason: 'inquiry_reason',
    assignedTo: 'assigned_to',
    doNotContact: 'do_not_contact',
    treatmentAmount: 'treatment_amount',
  };
  const sets: string[] = [];
  const params: unknown[] = [leadId];
  const fields: string[] = [];
  for (const [key, col] of Object.entries(map) as Array<[keyof LeadPatch, string]>) {
    if (patch[key] === undefined) continue;
    let value = patch[key];
    if (key === 'phone' && value) {
      value = normalizePhone(value as string);
      if (!value) throw badRequest('Teléfono inválido.', 'INVALID_PHONE');
    }
    if (key === 'email' && value) value = (value as string).toLowerCase();
    params.push(value);
    sets.push(`${col} = $${params.length}`);
    fields.push(key);
  }
  if (!sets.length) return { lead: await getLead(leadId, db), fields };
  const lead = await queryOne<LeadRow>(
    `UPDATE leads SET ${sets.join(', ')} WHERE id = $1 AND anonymized_at IS NULL RETURNING *`,
    params,
    db,
  );
  if (!lead) throw notFound('Lead no encontrado');
  return { lead, fields };
}

/** Guarda el RUT cifrado + índice ciego + pista. Devuelve ids de otros leads con el mismo RUT. */
export async function setLeadRut(leadId: string, rawRut: string, db: Queryable): Promise<string[]> {
  if (!isValidRut(rawRut)) throw badRequest('El RUT ingresado no es válido.', 'INVALID_RUT');
  const rut = normalizeRut(rawRut);
  const hash = blindIndex(rut, 'rut');
  await db.query(`UPDATE leads SET rut_enc = $2, rut_hash = $3, rut_hint = $4 WHERE id = $1`, [
    leadId,
    encrypt(rut, RUT_AAD),
    hash,
    rutHint(cleanRut(rut)),
  ]);
  const dups = await query<{ id: string }>(
    `SELECT id FROM leads WHERE rut_hash = $1 AND id <> $2 AND anonymized_at IS NULL`,
    [hash, leadId],
    db,
  );
  return dups.map((d) => d.id);
}

/** Historial cronológico del lead: mensajes, cambios de estado, seguimientos y consentimientos (HU08). */
export async function leadTimeline(leadId: string, opts: { includeMessages: boolean }) {
  const items = await query(
    `SELECT * FROM (
       SELECT 'status' AS kind, h.changed_at AS at, h.id::text AS id,
              jsonb_build_object('from', h.from_status, 'to', h.to_status, 'lostReason', h.lost_reason,
                                 'note', h.note, 'automatic', h.automatic, 'by', u.full_name) AS data
         FROM lead_status_history h LEFT JOIN users u ON u.id = h.changed_by
        WHERE h.lead_id = $1
       UNION ALL
       SELECT 'message', m.created_at, m.id::text,
              jsonb_build_object('direction', m.direction, 'channel', m.channel, 'body', m.body,
                                 'status', m.status, 'by', u.full_name, 'redacted', m.redacted,
                                 'media', m.payload->'media')
         FROM messages m JOIN conversations c ON c.id = m.conversation_id
         LEFT JOIN users u ON u.id = m.sent_by
        WHERE c.lead_id = $1 AND $2::boolean
       UNION ALL
       SELECT 'followup', f.created_at, f.id::text,
              jsonb_build_object('dueAt', f.due_at, 'note', f.note, 'status', f.status, 'by', u.full_name)
         FROM followups f LEFT JOIN users u ON u.id = f.created_by
        WHERE f.lead_id = $1
       UNION ALL
       SELECT 'consent', c.accepted_at, c.id::text,
              jsonb_build_object('policyVersion', c.policy_version, 'medium', c.medium, 'revokedAt', c.revoked_at)
         FROM consents c WHERE c.lead_id = $1
     ) t ORDER BY at ASC LIMIT 1000`,
    [leadId, opts.includeMessages],
  );
  return items;
}

export interface ManualLeadInput {
  fullName: string;
  phone?: string | null;
  email?: string | null;
  channel: Channel;
  campaign?: string | null;
  inquiryReason?: InquiryReason | null;
}

export async function createManualLead(input: ManualLeadInput, actorId: string, db: Queryable): Promise<LeadRow> {
  const phone = input.phone ? normalizePhone(input.phone) : null;
  if (input.phone && !phone) throw badRequest('Teléfono inválido.', 'INVALID_PHONE');
  if (phone) {
    const exists = await queryOne(`SELECT id FROM leads WHERE phone = $1`, [phone], db);
    if (exists) throw badRequest('Ya existe un lead con ese teléfono.', 'DUPLICATE_PHONE', { leadId: exists.id });
  }
  const lead = await queryOne<LeadRow>(
    `INSERT INTO leads (full_name, phone, email, channel, campaign, inquiry_reason, assigned_to, source_detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, '{"origin":"manual"}') RETURNING *`,
    [input.fullName, phone, input.email?.toLowerCase() ?? null, input.channel, input.campaign ?? null, input.inquiryReason ?? null, actorId],
    db,
  );
  await db.query(
    `INSERT INTO lead_status_history (lead_id, from_status, to_status, changed_by, note) VALUES ($1, NULL, 'nuevo', $2, 'Creado manualmente')`,
    [lead!.id, actorId],
  );
  return lead!;
}
