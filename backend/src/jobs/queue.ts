import { env } from '../config/env.js';
import { pool, queryOne, type Queryable } from '../db/pool.js';
import { logger } from '../lib/logger.js';

/**
 * Cola de trabajos sobre PostgreSQL (sin Redis ni servicios extra):
 * - Reclamo concurrente seguro con FOR UPDATE SKIP LOCKED (varias instancias pueden trabajar).
 * - Reintentos con retroceso exponencial: 30 s, 1 min, 2 min, 4 min...
 * - PermanentJobError marca el trabajo como fallido sin reintentar (p. ej. error de validación 4xx).
 */

export interface JobRow {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  attempts: number;
  max_attempts: number;
}

export class PermanentJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentJobError';
  }
}

export interface JobHandler {
  run(payload: Record<string, unknown>, job: JobRow): Promise<void>;
  /** Se llama en cada fallo; willRetry=false indica fallo definitivo. */
  onFailure?(payload: Record<string, unknown>, error: Error, willRetry: boolean): Promise<void>;
}

const handlers = new Map<string, JobHandler>();

export function registerJobHandler(type: string, handler: JobHandler): void {
  handlers.set(type, handler);
}

export async function enqueue(
  type: string,
  payload: Record<string, unknown>,
  opts: { runAt?: Date; maxAttempts?: number } = {},
  db: Queryable = pool,
): Promise<string> {
  const row = await queryOne<{ id: string }>(
    `INSERT INTO jobs (type, payload, run_at, max_attempts) VALUES ($1, $2, coalesce($3, now()), $4) RETURNING id::text`,
    [type, payload, opts.runAt ?? null, opts.maxAttempts ?? 5],
    db,
  );
  return row!.id;
}

async function claim(jobId?: string): Promise<JobRow | null> {
  return queryOne<JobRow>(
    `UPDATE jobs SET status = 'running', locked_at = now(), attempts = attempts + 1
      WHERE id = (
        SELECT id FROM jobs
         WHERE status = 'pending' AND run_at <= now() AND ($1::bigint IS NULL OR id = $1::bigint)
         ORDER BY run_at
         LIMIT 1
         FOR UPDATE SKIP LOCKED)
      RETURNING id::text, type, payload, attempts, max_attempts`,
    [jobId ?? null],
  );
}

export type JobOutcome = 'done' | 'retry' | 'failed' | 'not_claimed';

async function execute(job: JobRow): Promise<JobOutcome> {
  const handler = handlers.get(job.type);
  if (!handler) {
    await pool.query(`UPDATE jobs SET status = 'failed', last_error = $2 WHERE id = $1`, [job.id, 'Sin manejador']);
    return 'failed';
  }
  try {
    await handler.run(job.payload, job);
    await pool.query(`UPDATE jobs SET status = 'done', last_error = NULL, locked_at = NULL WHERE id = $1`, [job.id]);
    return 'done';
  } catch (err) {
    const error = err as Error;
    const willRetry = !(error instanceof PermanentJobError) && job.attempts < job.max_attempts;
    const delaySeconds = 30 * 2 ** (job.attempts - 1);
    await pool.query(
      `UPDATE jobs SET status = $2, last_error = $3, locked_at = NULL,
              run_at = CASE WHEN $2 = 'pending' THEN now() + make_interval(secs => $4) ELSE run_at END
        WHERE id = $1`,
      [job.id, willRetry ? 'pending' : 'failed', error.message.slice(0, 1000), delaySeconds],
    );
    logger.warn({ jobId: job.id, type: job.type, attempts: job.attempts, willRetry, err: error.message }, 'Trabajo falló');
    await handler.onFailure?.(job.payload, error, willRetry).catch((e) => logger.error({ err: e }, 'onFailure falló'));
    return willRetry ? 'retry' : 'failed';
  }
}

/** Ejecuta un trabajo específico de inmediato (si sigue pendiente). */
export async function runJobNow(jobId: string): Promise<JobOutcome> {
  const job = await claim(jobId);
  if (!job) return 'not_claimed';
  return execute(job);
}

/**
 * Procesa hasta `max` trabajos listos con `concurrency` trabajadores en paralelo.
 * Varias instancias pueden llamar a esto a la vez: SKIP LOCKED reparte los trabajos
 * sin duplicarlos (escalado horizontal de workers).
 */
export async function workQueue(max = 50, concurrency = env.JOB_CONCURRENCY): Promise<number> {
  let n = 0;
  const lane = async () => {
    while (n < max) {
      const job = await claim();
      if (!job) return;
      n++;
      await execute(job);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, lane));
  return n;
}

/** Libera trabajos que quedaron "running" por una caída del proceso. */
export async function recoverStaleJobs(): Promise<void> {
  await pool.query(
    `UPDATE jobs SET status = 'pending', locked_at = NULL
      WHERE status = 'running' AND locked_at < now() - interval '10 minutes'`,
  );
}
