import type { ClientRateLimitInfo, Options, Store } from 'express-rate-limit';
import { pool, queryOne } from '../db/pool.js';

/**
 * Almacén de límites de tasa compartido entre instancias, sobre una tabla
 * UNLOGGED de PostgreSQL (sin Redis). Con N réplicas, un atacante no puede
 * multiplicar sus intentos de login repartiéndolos entre instancias.
 * Un solo UPSERT atómico por solicitud.
 */
export class PostgresRateLimitStore implements Store {
  readonly localKeys = false;
  private windowMs = 60_000;

  constructor(readonly prefix: string) {}

  init(options: Options): void {
    this.windowMs = options.windowMs;
  }

  private key(k: string): string {
    return `${this.prefix}:${k}`;
  }

  async get(key: string): Promise<ClientRateLimitInfo | undefined> {
    const row = await queryOne<{ hits: number; reset_at: Date }>(
      `SELECT hits, reset_at FROM rate_limits WHERE key = $1 AND reset_at > now()`,
      [this.key(key)],
    );
    return row ? { totalHits: row.hits, resetTime: row.reset_at } : undefined;
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    const row = await queryOne<{ hits: number; reset_at: Date }>(
      `INSERT INTO rate_limits (key, hits, reset_at) VALUES ($1, 1, now() + make_interval(secs => $2))
       ON CONFLICT (key) DO UPDATE SET
         hits     = CASE WHEN rate_limits.reset_at <= now() THEN 1 ELSE rate_limits.hits + 1 END,
         reset_at = CASE WHEN rate_limits.reset_at <= now() THEN EXCLUDED.reset_at ELSE rate_limits.reset_at END
       RETURNING hits, reset_at`,
      [this.key(key), this.windowMs / 1000],
    );
    return { totalHits: row!.hits, resetTime: row!.reset_at };
  }

  async decrement(key: string): Promise<void> {
    await pool.query(`UPDATE rate_limits SET hits = greatest(hits - 1, 0) WHERE key = $1`, [this.key(key)]);
  }

  async resetKey(key: string): Promise<void> {
    await pool.query(`DELETE FROM rate_limits WHERE key = $1`, [this.key(key)]);
  }
}

/** Limpieza periódica de ventanas vencidas. */
export async function purgeExpiredRateLimits(): Promise<void> {
  await pool.query(`DELETE FROM rate_limits WHERE reset_at < now() - interval '1 hour'`);
}
