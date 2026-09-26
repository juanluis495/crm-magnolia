import http from 'node:http';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { pool } from './db/pool.js';
import './jobs/handlers.js';
import { startScheduler } from './jobs/scheduler.js';
import { logger } from './lib/logger.js';
import { closeRealtime, initRealtime } from './realtime/io.js';

/**
 * Punto de entrada. PROCESS_ROLE define qué hace este proceso:
 *   web    -> API + WebSocket (escala horizontalmente: N réplicas sin estado)
 *   worker -> cola de trabajos + tareas programadas (escala con N workers)
 *   all    -> ambos (desarrollo o instalación pequeña)
 */
const role = env.PROCESS_ROLE;

function workerHealthServer(): http.Server {
  // El worker no expone la API: solo un health check para el orquestador.
  return http.createServer(async (req, res) => {
    if (req.url !== '/api/health') {
      res.writeHead(404).end();
      return;
    }
    try {
      await pool.query('SELECT 1');
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"ok","role":"worker"}');
    } catch {
      res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"status":"degraded"}');
    }
  });
}

const server = role === 'worker' ? workerHealthServer() : http.createServer(createApp());
server.headersTimeout = 30_000;
server.requestTimeout = 60_000;

if (role !== 'worker') await initRealtime(server);
const stopScheduler = role !== 'web' ? await startScheduler() : null;

server.listen(env.PORT, () => {
  logger.info(
    { port: env.PORT, role, env: env.NODE_ENV, channels: env.CHANNELS_MODE, dentalink: env.DENTALINK_MODE, media: env.MEDIA_STORAGE },
    `CRM Magnolia (${role}) escuchando en http://localhost:${env.PORT}`,
  );
});

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Cerrando proceso...');
  await stopScheduler?.();
  await closeRealtime();
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (err) => logger.error({ err }, 'Promesa rechazada sin manejar'));
