import { pool } from '../db/pool.js';
import { logger } from '../lib/logger.js';
import { purgeExpiredRateLimits } from '../middleware/pgRateLimitStore.js';
import { sealAuditLog } from '../modules/audit/audit.service.js';
import { processDueFollowups } from '../modules/followups/followups.service.js';
import { processMediaDeletions, purgeExpiredMedia } from '../modules/media/media.service.js';
import { applyRetentionPolicy, purgeOldAudit } from '../modules/privacy/privacy.service.js';
import { JOBS_CHANNEL, listen, type Listener } from '../realtime/bus.js';
import { withLease } from './leases.js';
import { recoverStaleJobs, workQueue } from './queue.js';

/**
 * Planificador de los procesos worker.
 * - La cola de trabajos la procesan TODAS las instancias en paralelo (SKIP LOCKED).
 * - Las tareas "únicas" usan arrendamientos en PostgreSQL: con N workers, cada
 *   tarea corre en uno solo a la vez y, si ese proceso muere, otro la retoma.
 * - NOTIFY despierta la cola apenas se encola un trabajo (sin esperar el sondeo).
 */

interface Task {
  name: string;
  everyMs: number;
  initialDelayMs?: number;
  /** Duración del arrendamiento: debe superar el tiempo máximo esperado de la tarea. */
  leaseMs?: number;
  run: () => Promise<unknown>;
}

export async function housekeeping(): Promise<void> {
  await recoverStaleJobs();
  await pool.query(`DELETE FROM sessions WHERE expires_at < now() - interval '1 day' OR revoked_at < now() - interval '1 day'`);
  await pool.query(`DELETE FROM consent_requests WHERE expires_at < now() - interval '30 days'`);
  await pool.query(
    `DELETE FROM webhook_events WHERE (status = 'processed' AND received_at < now() - interval '30 days')
                                  OR (status = 'failed' AND received_at < now() - interval '90 days')`,
  );
  await pool.query(`DELETE FROM notifications WHERE read_at < now() - interval '90 days'`);
  await pool.query(`DELETE FROM jobs WHERE status = 'done' AND updated_at < now() - interval '30 days'`);
  await pool.query(`DELETE FROM realtime_payloads WHERE created_at < now() - interval '1 hour'`);
  await purgeExpiredRateLimits();
}

async function retention(): Promise<void> {
  await applyRetentionPolicy();
  const media = await purgeExpiredMedia();
  if (media) logger.info({ media }, 'Adjuntos eliminados por política de retención');
  const purged = await purgeOldAudit();
  if (purged) logger.info({ purged }, 'Auditoría antigua purgada según AUDIT_RETENTION_MONTHS');
}

const TASKS: Task[] = [
  { name: 'cola-trabajos', everyMs: 3_000, run: () => workQueue() },
  { name: 'sellado-auditoria', everyMs: 2_000, leaseMs: 60_000, run: sealAuditLog },
  { name: 'recordatorios', everyMs: 30_000, leaseMs: 120_000, run: processDueFollowups },
  { name: 'borrado-adjuntos-s3', everyMs: 60_000, leaseMs: 300_000, run: processMediaDeletions },
  { name: 'mantencion', everyMs: 3_600_000, initialDelayMs: 15_000, leaseMs: 600_000, run: housekeeping },
  { name: 'retencion', everyMs: 6 * 3_600_000, initialDelayMs: 30_000, leaseMs: 1_800_000, run: retention },
];

export async function startScheduler(): Promise<() => Promise<void>> {
  const timers: NodeJS.Timeout[] = [];
  const kicks = new Map<string, () => void>();

  for (const task of TASKS) {
    let running = false;
    let again = false;
    const tick = async () => {
      if (running) {
        again = true; // se pidió otra ejecución mientras corría: se repite al terminar
        return;
      }
      running = true;
      try {
        do {
          again = false;
          if (task.leaseMs) await withLease(task.name, task.leaseMs, task.run);
          else await task.run();
        } while (again);
      } catch (err) {
        logger.error({ err, task: task.name }, 'Tarea programada falló');
      } finally {
        running = false;
      }
    };
    kicks.set(task.name, () => void tick());
    const start = setTimeout(() => {
      void tick();
      timers.push(setInterval(tick, task.everyMs));
    }, task.initialDelayMs ?? task.everyMs);
    timers.push(start);
  }

  // Despertar inmediato de la cola al encolar (trigger jobs_notify).
  const listener: Listener = await listen([JOBS_CHANNEL], () => kicks.get('cola-trabajos')?.());
  logger.info('Planificador y cola de trabajos iniciados');

  return async () => {
    timers.forEach((t) => clearTimeout(t));
    await listener.close();
  };
}
