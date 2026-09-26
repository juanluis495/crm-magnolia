import type { Request } from 'express';
import { pool, query, queryOne, type Queryable } from '../../db/pool.js';

/**
 * Registro de auditoría (RNF3, HU13): usuario, acción, fecha, IP.
 * La tabla es de solo inserción y encadena hashes (ver migración 001).
 * Regla: la metadata NUNCA incluye valores de datos personales (RUT, nombres,
 * teléfonos); solo identificadores y nombres de campos.
 */

export interface AuditEntry {
  action: string;
  entityType?: string | null;
  entityId?: string | null;
  metadata?: Record<string, unknown>;
  userId?: string | null;
  userEmail?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

export async function audit(entry: AuditEntry, db: Queryable = pool): Promise<void> {
  await db.query(
    `INSERT INTO audit_log (user_id, user_email, action, entity_type, entity_id, ip, user_agent, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      entry.userId ?? null,
      entry.userEmail ?? null,
      entry.action,
      entry.entityType ?? null,
      entry.entityId ?? null,
      entry.ip ?? null,
      entry.userAgent?.slice(0, 300) ?? null,
      JSON.stringify(entry.metadata ?? {}),
    ],
  );
}

export function requestMeta(req: Request): { ip: string | null; userAgent: string | null } {
  return { ip: req.ip ?? null, userAgent: req.get('user-agent') ?? null };
}

export function auditReq(
  req: Request,
  action: string,
  entityType?: string | null,
  entityId?: string | null,
  metadata?: Record<string, unknown>,
  db: Queryable = pool,
): Promise<void> {
  return audit(
    {
      action,
      entityType,
      entityId,
      metadata,
      userId: req.auth?.userId ?? null,
      userEmail: req.auth?.email ?? null,
      ...requestMeta(req),
    },
    db,
  );
}

export interface AuditFilters {
  action?: string;
  userId?: string;
  entityType?: string;
  entityId?: string;
  from?: Date;
  to?: Date;
  limit: number;
  /** Cursor: id del último registro de la página anterior (paginación keyset, sin COUNT(*)). */
  beforeId?: string;
}

export async function listAudit(f: AuditFilters) {
  const where: string[] = [];
  const params: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    params.push(v);
    where.push(sql.replace('?', `$${params.length}`));
  };
  if (f.action) add('action LIKE ?', `${f.action.replace(/[%_]/g, '')}%`);
  if (f.userId) add('user_id = ?', f.userId);
  if (f.entityType) add('entity_type = ?', f.entityType);
  if (f.entityId) add('entity_id = ?', f.entityId);
  if (f.from) add('occurred_at >= ?', f.from);
  if (f.to) add('occurred_at < ?', f.to);
  if (f.beforeId) add('a.id < ?', f.beforeId);
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  params.push(f.limit + 1);
  // ORDER BY a.id (columna bigint de la tabla): un "ORDER BY id" sin calificar tomaría
  // el alias de salida id::text y ordenaría como texto ("99" > "235").
  const rows = await query(
    `SELECT a.id::text AS id, seq, occurred_at, user_id, user_email, action, entity_type, entity_id, host(ip) AS ip, user_agent, metadata
       FROM audit_log a ${whereSql}
      ORDER BY a.id DESC
      LIMIT $${params.length}`,
    params,
  );
  const page = rows.slice(0, f.limit);
  return { rows: page, nextCursor: rows.length > f.limit ? String(page[page.length - 1]!.id) : null };
}

/**
 * Sella en la cadena de hashes los registros pendientes (en lotes, en orden).
 * La inserción de auditoría no toma candados; esta tarea corre en segundo plano.
 */
export async function sealAuditLog(batch = 1000): Promise<number> {
  let total = 0;
  for (let i = 0; i < 50; i++) {
    const row = await queryOne<{ n: number }>(`SELECT audit_seal($1) AS n`, [batch]);
    total += row?.n ?? 0;
    if ((row?.n ?? 0) < batch) break;
  }
  return total;
}

/**
 * Verifica la integridad de la cadena: cada fila sellada debe tener el hash
 * recalculado correcto y apuntar al hash de la fila anterior.
 */
export async function verifyAuditChain(): Promise<{ ok: boolean; checked: number; brokenAtSeq: number | null; pending: number }> {
  await sealAuditLog();
  // Todo el cálculo ocurre en PostgreSQL y devuelve una sola fila (no carga millones de filas en memoria).
  const r = await queryOne<{ checked: number; broken: string | null; pending: number }>(
    `SELECT count(*)::int AS checked,
            min(seq) FILTER (WHERE NOT (valid_hash AND valid_link))::text AS broken,
            (SELECT count(*)::int FROM audit_log WHERE seq IS NULL) AS pending
       FROM (SELECT seq,
                    hash = audit_row_digest(a) AS valid_hash,
                    (lag(hash) OVER (ORDER BY seq) IS NULL OR prev_hash = lag(hash) OVER (ORDER BY seq)) AS valid_link
               FROM audit_log a
              WHERE seq IS NOT NULL) t`,
  );
  return { ok: !r?.broken, checked: r?.checked ?? 0, brokenAtSeq: r?.broken ? Number(r.broken) : null, pending: r?.pending ?? 0 };
}
