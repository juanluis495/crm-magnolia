import { hostname } from 'node:os';
import { pool, queryOne } from '../db/pool.js';
import { randomToken } from '../lib/crypto.js';

/**
 * Arrendamientos (leases) en PostgreSQL: con varias instancias worker, cada tarea
 * programada se ejecuta en una sola a la vez. A diferencia de pg_advisory_lock de
 * sesión, funciona detrás de PgBouncer en modo transacción, y si un proceso muere
 * el arrendamiento simplemente expira.
 */

export const HOLDER = `${hostname()}:${process.pid}:${randomToken(4)}`;

export async function tryAcquireLease(name: string, ttlMs: number): Promise<boolean> {
  const row = await queryOne<{ holder: string }>(
    `INSERT INTO scheduler_leases (name, holder, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3))
     ON CONFLICT (name) DO UPDATE SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at
      WHERE scheduler_leases.expires_at < now() OR scheduler_leases.holder = EXCLUDED.holder
     RETURNING holder`,
    [name, HOLDER, ttlMs / 1000],
  );
  return row?.holder === HOLDER;
}

export async function releaseLease(name: string): Promise<void> {
  await pool.query(`UPDATE scheduler_leases SET expires_at = now() WHERE name = $1 AND holder = $2`, [name, HOLDER]);
}

/** Ejecuta fn solo si obtiene el arrendamiento. Devuelve true si se ejecutó. */
export async function withLease(name: string, ttlMs: number, fn: () => Promise<unknown>): Promise<boolean> {
  if (!(await tryAcquireLease(name, ttlMs))) return false;
  try {
    await fn();
  } finally {
    await releaseLease(name).catch(() => undefined);
  }
  return true;
}
