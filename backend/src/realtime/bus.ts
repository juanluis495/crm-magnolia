import pg from 'pg';
import { env } from '../config/env.js';
import { pool, queryOne } from '../db/pool.js';
import { logger } from '../lib/logger.js';

/**
 * Bus de eventos entre procesos sobre PostgreSQL LISTEN/NOTIFY (sin Redis).
 *
 * Cualquier proceso (réplica web, worker, script) publica un comando; TODAS las
 * réplicas web lo reciben y lo aplican a sus propios sockets. Así el tiempo real
 * funciona con N instancias detrás de un balanceador y desde los workers.
 *
 * NOTIFY admite hasta 8000 bytes: los eventos más grandes se guardan en la tabla
 * UNLOGGED realtime_payloads y se notifica solo su id.
 */

export const REALTIME_CHANNEL = 'magnolia_realtime';
export const JOBS_CHANNEL = 'magnolia_jobs';
const MAX_NOTIFY_BYTES = 7_900;

export type BusCommand =
  | { kind: 'emit'; room: string; event: string; data: unknown }
  | { kind: 'disconnect'; room: string };

export async function publish(cmd: BusCommand): Promise<void> {
  const json = JSON.stringify(cmd);
  if (Buffer.byteLength(json) <= MAX_NOTIFY_BYTES) {
    await pool.query('SELECT pg_notify($1, $2)', [REALTIME_CHANNEL, json]);
    return;
  }
  const row = await queryOne<{ id: string }>(`INSERT INTO realtime_payloads (payload) VALUES ($1) RETURNING id::text`, [json]);
  await pool.query('SELECT pg_notify($1, $2)', [REALTIME_CHANNEL, JSON.stringify({ ref: row!.id })]);
}

/** Publicación "dispara y olvida": una falla del bus nunca revierte la operación de negocio. */
export function publishSafe(cmd: BusCommand): void {
  publish(cmd).catch((err) => logger.warn({ err }, 'No se pudo publicar un evento en tiempo real'));
}

/** Resuelve un mensaje recibido (inline o referencia a realtime_payloads). */
export async function decodeCommand(payload: string): Promise<BusCommand | null> {
  try {
    const parsed = JSON.parse(payload) as BusCommand | { ref: string };
    if ('ref' in parsed) {
      const row = await queryOne<{ payload: BusCommand }>(`SELECT payload FROM realtime_payloads WHERE id = $1`, [parsed.ref]);
      return row?.payload ?? null;
    }
    return parsed;
  } catch (err) {
    logger.warn({ err }, 'Evento en tiempo real inválido');
    return null;
  }
}

export interface Listener {
  close(): Promise<void>;
}

/**
 * Escucha canales con una conexión DIRECTA dedicada (LISTEN no funciona a través
 * de PgBouncer en modo transacción) y se reconecta sola con retroceso exponencial.
 */
export async function listen(channels: string[], onMessage: (channel: string, payload: string) => void): Promise<Listener> {
  let current: pg.Client | null = null;
  let closed = false;
  let attempt = 0;

  const scheduleReconnect = (c: pg.Client) => {
    if (closed || c !== current) return;
    current = null;
    c.removeAllListeners('notification');
    c.end().catch(() => undefined);
    const delay = Math.min(30_000, 500 * 2 ** attempt++);
    logger.warn({ delay }, 'Conexión LISTEN perdida; reintentando');
    setTimeout(() => void connect(), delay).unref();
  };

  const connect = async (): Promise<void> => {
    if (closed) return;
    const c = new pg.Client({
      connectionString: env.REALTIME_DATABASE_URL || env.DATABASE_URL,
      ssl: env.DATABASE_SSL ? { rejectUnauthorized: true } : undefined,
      application_name: 'magnolia-listener',
      keepAlive: true,
    });
    current = c;
    c.on('notification', (msg) => onMessage(msg.channel, msg.payload ?? ''));
    c.on('error', () => scheduleReconnect(c));
    c.on('end', () => scheduleReconnect(c));
    try {
      await c.connect();
      // Los nombres de canal son constantes internas (no provienen del usuario).
      for (const ch of channels) await c.query(`LISTEN "${ch}"`);
      attempt = 0;
    } catch (err) {
      logger.warn({ err }, 'No se pudo iniciar LISTEN');
      scheduleReconnect(c);
    }
  };

  await connect();
  return {
    async close() {
      closed = true;
      const c = current;
      current = null;
      if (c) {
        c.removeAllListeners();
        await c.end().catch(() => undefined);
      }
    },
  };
}
