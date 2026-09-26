import type { Server as HttpServer } from 'node:http';
import { Server, type Socket } from 'socket.io';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { hasPermission, type Role } from '../modules/auth/permissions.js';
import { findSessionByToken, SESSION_COOKIE } from '../modules/auth/session.service.js';
import { decodeCommand, listen, publishSafe, REALTIME_CHANNEL, type Listener } from './bus.js';

/**
 * Tiempo real por WebSocket (RNF6: mensajes en bandeja < 5 s), escalable horizontalmente.
 * - Autenticación con la misma cookie de sesión (sesión con 2FA verificada).
 * - Se valida el Origin para evitar Cross-Site WebSocket Hijacking.
 * - Salas por permiso: "inbox" (bandeja), "leads" (tablero), "user:<id>" (notificaciones).
 * - Los eventos NO se emiten directo al socket local: se publican en el bus de
 *   PostgreSQL y cada réplica web los entrega a sus propios clientes. Así funciona
 *   con N réplicas y también cuando el evento nace en un worker.
 */

let io: Server | null = null;
let busListener: Listener | null = null;
const REVALIDATE_MS = 60_000;

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

const allowedOrigin = new URL(env.APP_BASE_URL).origin;

/** Crea un servidor socket.io (una réplica). Exportado para pruebas de varias instancias. */
export function createRealtimeServer(server: HttpServer): Server {
  const srv = new Server(server, {
    path: '/socket.io',
    serveClient: false,
    cors: { origin: allowedOrigin, credentials: true },
    allowRequest: (req, cb) => {
      const origin = req.headers.origin;
      cb(null, !origin || origin === allowedOrigin);
    },
    maxHttpBufferSize: 16_384,
  });

  srv.use(async (socket, next) => {
    try {
      const token = parseCookies(socket.handshake.headers.cookie)[SESSION_COOKIE];
      const s = token ? await findSessionByToken(token) : null;
      if (!s || !s.mfa_verified || s.must_change_password) return next(new Error('UNAUTHENTICATED'));
      socket.data.token = token;
      socket.data.userId = s.user_id;
      socket.data.sessionId = s.session_id;
      socket.data.role = s.role;
      next();
    } catch (err) {
      next(err as Error);
    }
  });

  srv.on('connection', (socket: Socket) => {
    const role = socket.data.role as Role;
    void socket.join(`user:${socket.data.userId}`);
    void socket.join(`session:${socket.data.sessionId}`);
    if (hasPermission(role, 'inbox:read')) void socket.join('inbox');
    if (hasPermission(role, 'leads:read')) void socket.join('leads');
    if (hasPermission(role, 'leads:read_derived')) void socket.join('leads:derived');

    const timer = setInterval(async () => {
      const s = await findSessionByToken(socket.data.token).catch(() => null);
      if (!s || !s.mfa_verified) socket.disconnect(true);
    }, REVALIDATE_MS);
    socket.on('disconnect', () => clearInterval(timer));
  });
  return srv;
}

/** Conecta una réplica al bus: aplica localmente cada comando publicado por cualquier proceso. */
export function attachBus(target: Server): Promise<Listener> {
  return listen([REALTIME_CHANNEL], (_channel, payload) => {
    void decodeCommand(payload).then((cmd) => {
      if (!cmd) return;
      if (cmd.kind === 'emit') target.to(cmd.room).emit(cmd.event, cmd.data);
      else target.in(cmd.room).disconnectSockets(true);
    });
  });
}

export async function initRealtime(server: HttpServer): Promise<Server> {
  io = createRealtimeServer(server);
  busListener = await attachBus(io);
  logger.info('Tiempo real (socket.io + bus PostgreSQL) inicializado');
  return io;
}

export function emitToInbox(event: string, data: unknown): void {
  publishSafe({ kind: 'emit', room: 'inbox', event, data });
}

/** Cambios de leads: al tablero completo y, si el lead está derivado, a los odontólogos. */
export function emitLeadUpdated(lead: { id: string; status: string }): void {
  const data = { id: lead.id, status: lead.status };
  publishSafe({ kind: 'emit', room: 'leads', event: 'lead:updated', data });
  if (lead.status === 'cita_agendada') publishSafe({ kind: 'emit', room: 'leads:derived', event: 'lead:updated', data });
}

export function emitToUser(userId: string, event: string, data: unknown): void {
  publishSafe({ kind: 'emit', room: `user:${userId}`, event, data });
}

/** Cierra de inmediato los sockets de una sesión/usuario en TODAS las réplicas. */
export function disconnectSession(sessionId: string): void {
  publishSafe({ kind: 'disconnect', room: `session:${sessionId}` });
}

export function disconnectUser(userId: string): void {
  publishSafe({ kind: 'disconnect', room: `user:${userId}` });
}

export async function closeRealtime(): Promise<void> {
  await busListener?.close();
  busListener = null;
  if (io) await io.close();
  io = null;
}
