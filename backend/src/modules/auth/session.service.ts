import type { CookieOptions, Response } from 'express';
import { env } from '../../config/env.js';
import { pool, queryOne, type Queryable } from '../../db/pool.js';
import { randomToken, sha256Hex } from '../../lib/crypto.js';
import type { Role } from './permissions.js';

/**
 * Sesiones de servidor almacenadas en PostgreSQL (revocables al instante, sin Redis).
 * - El token viaja solo en una cookie HttpOnly + SameSite=Strict (+ Secure y prefijo __Host- en producción).
 * - En la base se guarda únicamente SHA-256(token).
 * - Expiración por inactividad (SESSION_IDLE_MINUTES) y absoluta (SESSION_ABSOLUTE_HOURS).
 * - Una sesión nace "pendiente de 2FA" y dura 10 minutos hasta verificar el segundo factor;
 *   al verificarlo se rota el token (previene fijación de sesión).
 */

export const SESSION_COOKIE = env.COOKIE_SECURE ? '__Host-mg_sid' : 'mg_sid';
const PENDING_MFA_MINUTES = 10;

export interface SessionRecord {
  session_id: string;
  user_id: string;
  email: string;
  full_name: string;
  role: Role;
  mfa_verified: boolean;
  csrf_token: string;
  must_change_password: boolean;
  totp_enabled: boolean;
  last_seen_at: Date;
}

export async function createSession(
  userId: string,
  meta: { ip: string | null; userAgent: string | null },
  db: Queryable = pool,
): Promise<{ token: string; csrfToken: string; sessionId: string }> {
  const token = randomToken(32);
  const csrfToken = randomToken(24);
  const row = await queryOne<{ id: string }>(
    `INSERT INTO sessions (user_id, token_hash, csrf_token, mfa_verified, ip, user_agent, expires_at)
     VALUES ($1, $2, $3, false, $4, $5, now() + make_interval(mins => $6))
     RETURNING id`,
    [userId, sha256Hex(token), csrfToken, meta.ip, meta.userAgent?.slice(0, 300) ?? null, PENDING_MFA_MINUTES],
    db,
  );
  return { token, csrfToken, sessionId: row!.id };
}

export async function findSessionByToken(token: string): Promise<SessionRecord | null> {
  if (!token || token.length > 128) return null;
  return queryOne<SessionRecord>(
    `SELECT s.id AS session_id, s.mfa_verified, s.csrf_token, s.last_seen_at,
            u.id AS user_id, u.email, u.full_name, u.role, u.must_change_password, u.totp_enabled
       FROM sessions s
       JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1
        AND s.revoked_at IS NULL
        AND s.expires_at > now()
        AND s.last_seen_at > now() - make_interval(mins => $2)
        AND u.is_active`,
    [sha256Hex(token), env.SESSION_IDLE_MINUTES],
  );
}

/** Actualiza la marca de actividad como máximo cada 30 s para no escribir en cada request. */
export async function touchSession(sessionId: string): Promise<void> {
  await pool.query(
    `UPDATE sessions SET last_seen_at = now() WHERE id = $1 AND last_seen_at < now() - interval '30 seconds'`,
    [sessionId],
  );
}

/** Marca la sesión como verificada con 2FA y rota el token. Devuelve el nuevo token. */
export async function elevateSession(sessionId: string, db: Queryable = pool): Promise<string> {
  const token = randomToken(32);
  await db.query(
    `UPDATE sessions
        SET token_hash = $2, mfa_verified = true, last_seen_at = now(),
            expires_at = now() + make_interval(hours => $3)
      WHERE id = $1 AND revoked_at IS NULL`,
    [sessionId, sha256Hex(token), env.SESSION_ABSOLUTE_HOURS],
  );
  return token;
}

export async function revokeSession(sessionId: string, db: Queryable = pool): Promise<void> {
  await db.query(`UPDATE sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL`, [sessionId]);
}

export async function revokeUserSessions(userId: string, exceptSessionId?: string, db: Queryable = pool): Promise<void> {
  await db.query(
    `UPDATE sessions SET revoked_at = now()
      WHERE user_id = $1 AND revoked_at IS NULL AND ($2::uuid IS NULL OR id <> $2::uuid)`,
    [userId, exceptSessionId ?? null],
  );
}

function cookieOptions(): CookieOptions {
  return {
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: 'strict',
    path: '/',
    maxAge: env.SESSION_ABSOLUTE_HOURS * 3600 * 1000,
  };
}

export function setSessionCookie(res: Response, token: string): void {
  res.cookie(SESSION_COOKIE, token, cookieOptions());
}

export function clearSessionCookie(res: Response): void {
  const { maxAge: _maxAge, ...opts } = cookieOptions();
  res.clearCookie(SESSION_COOKIE, opts);
}
