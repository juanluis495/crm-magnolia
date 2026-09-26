import { pool, query, queryOne } from '../../db/pool.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { audit } from '../audit/audit.service.js';
import type { Actor } from '../auth/types.js';
import { notifyPermission, notifyUsers } from '../notifications/notifications.service.js';

/** Seguimientos programados y recordatorios (RF7, HU07). */

const SELECT = `
  SELECT f.id, f.lead_id, f.assigned_to, a.full_name AS assigned_to_name, f.due_at, f.note, f.status,
         f.notified_at, f.completed_at, f.created_at, c.full_name AS created_by_name,
         l.full_name AS lead_name, l.channel AS lead_channel, l.status AS lead_status
    FROM followups f
    JOIN leads l ON l.id = f.lead_id
    LEFT JOIN users a ON a.id = f.assigned_to
    LEFT JOIN users c ON c.id = f.created_by`;

function toDto(r: Record<string, unknown>) {
  return {
    id: r.id,
    leadId: r.lead_id,
    leadName: r.lead_name,
    leadChannel: r.lead_channel,
    leadStatus: r.lead_status,
    assignedTo: r.assigned_to,
    assignedToName: r.assigned_to_name,
    dueAt: r.due_at,
    note: r.note,
    status: r.status,
    overdue: r.status === 'pendiente' && (r.due_at as Date) < new Date(),
    notifiedAt: r.notified_at,
    completedAt: r.completed_at,
    createdAt: r.created_at,
    createdByName: r.created_by_name,
  };
}

export async function listFollowups(f: {
  userId?: string;
  leadId?: string;
  status?: 'pendiente' | 'completado' | 'cancelado';
  limit: number;
}) {
  const where: string[] = ['l.anonymized_at IS NULL'];
  const params: unknown[] = [];
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  if (f.userId) where.push(`f.assigned_to = ${p(f.userId)}`);
  if (f.leadId) where.push(`f.lead_id = ${p(f.leadId)}`);
  if (f.status) where.push(`f.status = ${p(f.status)}`);
  const rows = await query(
    `${SELECT} WHERE ${where.join(' AND ')}
      ORDER BY CASE WHEN f.status = 'pendiente' THEN 0 ELSE 1 END, f.due_at ASC LIMIT ${p(f.limit)}`,
    params,
  );
  return rows.map(toDto);
}

export async function createFollowup(
  leadId: string,
  input: { dueAt: Date; note: string; assignedTo?: string | null },
  actor: Actor,
) {
  if (input.dueAt.getTime() < Date.now() - 60_000) throw badRequest('La fecha del seguimiento debe ser futura.', 'PAST_DUE');
  const lead = await queryOne(`SELECT id FROM leads WHERE id = $1 AND anonymized_at IS NULL`, [leadId]);
  if (!lead) throw notFound('Lead no encontrado');
  const row = await queryOne<{ id: string }>(
    `INSERT INTO followups (lead_id, assigned_to, due_at, note, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [leadId, input.assignedTo ?? actor.userId, input.dueAt, input.note, actor.userId],
  );
  await audit({ action: 'followup.created', entityType: 'lead', entityId: leadId, metadata: { followupId: row!.id }, userId: actor.userId, userEmail: actor.email, ip: actor.ip, userAgent: actor.userAgent });
  return toDto((await queryOne(`${SELECT} WHERE f.id = $1`, [row!.id]))!);
}

export async function updateFollowup(
  id: string,
  patch: { status?: 'pendiente' | 'completado' | 'cancelado'; dueAt?: Date; note?: string; assignedTo?: string | null },
  actor: Actor,
) {
  const row = await queryOne<{ id: string; lead_id: string }>(
    `UPDATE followups
        SET status = coalesce($2, status),
            due_at = coalesce($3, due_at),
            note = coalesce($4, note),
            assigned_to = CASE WHEN $6 THEN $5 ELSE assigned_to END,
            completed_at = CASE WHEN $2 = 'completado' THEN now() WHEN $2 IS NOT NULL THEN NULL ELSE completed_at END,
            -- Si se reprograma, se vuelve a notificar al vencer.
            notified_at = CASE WHEN $3 IS NOT NULL THEN NULL ELSE notified_at END
      WHERE id = $1 RETURNING id, lead_id`,
    [id, patch.status ?? null, patch.dueAt ?? null, patch.note ?? null, patch.assignedTo ?? null, patch.assignedTo !== undefined],
  );
  if (!row) throw notFound('Seguimiento no encontrado');
  await audit({ action: 'followup.updated', entityType: 'lead', entityId: row.lead_id, metadata: { followupId: id, fields: Object.keys(patch) }, userId: actor.userId, userEmail: actor.email, ip: actor.ip, userAgent: actor.userAgent });
  return toDto((await queryOne(`${SELECT} WHERE f.id = $1`, [id]))!);
}

/** Tarea programada: notifica en el sistema los seguimientos vencidos (una sola vez cada uno). */
export async function processDueFollowups(): Promise<number> {
  const due = await query<{ id: string; lead_id: string; assigned_to: string | null; note: string; lead_name: string | null }>(
    `UPDATE followups f SET notified_at = now()
       FROM leads l
      WHERE l.id = f.lead_id AND f.status = 'pendiente' AND f.notified_at IS NULL AND f.due_at <= now()
      RETURNING f.id, f.lead_id, f.assigned_to, f.note, l.full_name AS lead_name`,
  );
  for (const f of due) {
    const n = {
      type: 'followup.due',
      title: `Seguimiento pendiente: ${f.lead_name ?? 'lead sin nombre'}`,
      body: f.note,
      link: `/leads/${f.lead_id}`,
    };
    if (f.assigned_to) await notifyUsers([f.assigned_to], n, pool);
    else await notifyPermission('followups:manage', n, pool);
  }
  return due.length;
}
