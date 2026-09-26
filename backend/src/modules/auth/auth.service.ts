import QRCode from 'qrcode';
import { env } from '../../config/env.js';
import { pool, queryOne, withTransaction } from '../../db/pool.js';
import { decrypt, encrypt } from '../../lib/crypto.js';
import { AppError, badRequest, conflict, unauthorized } from '../../lib/errors.js';
import { getDummyHash, hashPassword, passwordPolicyErrors, verifyPassword } from '../../lib/password.js';
import { generateTotpSecret, otpauthUrl, verifyTotp } from '../../lib/totp.js';
import { disconnectUser } from '../../realtime/io.js';
import { audit } from '../audit/audit.service.js';
import { createSession, elevateSession, revokeUserSessions } from './session.service.js';
import type { Role } from './permissions.js';

interface UserAuthRow {
  id: string;
  email: string;
  full_name: string;
  role: Role;
  password_hash: string;
  must_change_password: boolean;
  totp_secret_enc: string | null;
  totp_enabled: boolean;
  totp_last_step: string | null;
  is_active: boolean;
  locked_until: Date | null;
}

export type LoginStage = 'mfa_required' | 'mfa_setup_required';

interface Meta {
  ip: string | null;
  userAgent: string | null;
}

const INVALID_CREDENTIALS = 'Correo o contraseña incorrectos.';
const TOTP_AAD = 'users.totp_secret';

function lockedError(until: Date): AppError {
  const minutes = Math.max(1, Math.ceil((until.getTime() - Date.now()) / 60_000));
  return new AppError(
    423,
    'ACCOUNT_LOCKED',
    `Cuenta bloqueada temporalmente por intentos fallidos. Intenta nuevamente en ${minutes} minuto(s).`,
  );
}

/**
 * Registra un intento fallido (contraseña o código 2FA). Al llegar a
 * LOGIN_MAX_ATTEMPTS la cuenta se bloquea LOGIN_LOCK_MINUTES (HU12).
 * El contador solo se reinicia tras un inicio de sesión COMPLETO (con 2FA),
 * para que conocer la contraseña no permita intentos ilimitados de 2FA.
 */
async function registerFailure(user: UserAuthRow, reason: string, meta: Meta): Promise<Date | null> {
  const row = await queryOne<{ locked_until: Date | null }>(
    `UPDATE users
        SET failed_attempts = CASE WHEN failed_attempts + 1 >= $2 THEN 0 ELSE failed_attempts + 1 END,
            locked_until    = CASE WHEN failed_attempts + 1 >= $2 THEN now() + make_interval(mins => $3)
                                   ELSE locked_until END
      WHERE id = $1
      RETURNING CASE WHEN locked_until > now() THEN locked_until END AS locked_until`,
    [user.id, env.LOGIN_MAX_ATTEMPTS, env.LOGIN_LOCK_MINUTES],
  );
  await audit({ action: 'auth.login_failed', entityType: 'user', entityId: user.id, userEmail: user.email, metadata: { reason }, ...meta });
  if (row?.locked_until) {
    await audit({ action: 'auth.account_locked', entityType: 'user', entityId: user.id, userEmail: user.email, ...meta });
    return row.locked_until;
  }
  return null;
}

async function loadUserByEmail(email: string): Promise<UserAuthRow | null> {
  return queryOne<UserAuthRow>(
    `SELECT id, email, full_name, role, password_hash, must_change_password, totp_secret_enc, totp_enabled,
            totp_last_step, is_active, locked_until
       FROM users WHERE email = $1`,
    [email.trim().toLowerCase()],
  );
}

async function loadUserById(id: string): Promise<UserAuthRow | null> {
  return queryOne<UserAuthRow>(
    `SELECT id, email, full_name, role, password_hash, must_change_password, totp_secret_enc, totp_enabled,
            totp_last_step, is_active, locked_until
       FROM users WHERE id = $1`,
    [id],
  );
}

export async function login(
  email: string,
  password: string,
  meta: Meta,
): Promise<{ token: string; csrfToken: string; stage: LoginStage }> {
  const user = await loadUserByEmail(email);

  if (!user || !user.is_active) {
    // Igualamos el tiempo de respuesta para no revelar si el correo existe.
    await verifyPassword(await getDummyHash(), password);
    await audit({
      action: 'auth.login_failed',
      userEmail: email.slice(0, 254).toLowerCase(),
      metadata: { reason: user ? 'inactive_user' : 'unknown_user' },
      ...meta,
    });
    throw unauthorized(INVALID_CREDENTIALS, 'INVALID_CREDENTIALS');
  }

  if (user.locked_until && user.locked_until > new Date()) throw lockedError(user.locked_until);

  if (!(await verifyPassword(user.password_hash, password))) {
    const lockedUntil = await registerFailure(user, 'bad_password', meta);
    if (lockedUntil) throw lockedError(lockedUntil);
    throw unauthorized(INVALID_CREDENTIALS, 'INVALID_CREDENTIALS');
  }

  const session = await createSession(user.id, meta);
  await audit({ action: 'auth.password_ok', entityType: 'user', entityId: user.id, userId: user.id, userEmail: user.email, ...meta });
  return { ...session, stage: user.totp_enabled ? 'mfa_required' : 'mfa_setup_required' };
}

/** Genera (o regenera) el secreto TOTP de un usuario que aún no activa 2FA. */
export async function beginTotpSetup(userId: string): Promise<{ otpauthUrl: string; qrDataUrl: string; secret: string }> {
  const user = await loadUserById(userId);
  if (!user) throw unauthorized();
  if (user.totp_enabled) throw conflict('La verificación en dos pasos ya está activa.', 'MFA_ALREADY_ENABLED');
  const secret = generateTotpSecret();
  await pool.query(`UPDATE users SET totp_secret_enc = $2, totp_last_step = NULL WHERE id = $1`, [
    userId,
    encrypt(secret, TOTP_AAD),
  ]);
  const url = otpauthUrl(secret, user.email, env.CLINIC_NAME);
  // El QR se genera en el servidor: el secreto nunca se envía a servicios de terceros.
  const qrDataUrl = await QRCode.toDataURL(url, { errorCorrectionLevel: 'M', margin: 1, width: 220 });
  return { otpauthUrl: url, qrDataUrl, secret };
}

export async function verifySecondFactor(
  sessionId: string,
  userId: string,
  code: string,
  meta: Meta,
): Promise<{ token: string }> {
  const user = await loadUserById(userId);
  if (!user || !user.is_active) throw unauthorized();
  if (user.locked_until && user.locked_until > new Date()) throw lockedError(user.locked_until);
  if (!user.totp_secret_enc) throw badRequest('Primero configura la verificación en dos pasos.', 'MFA_NOT_SETUP');

  const secret = decrypt(user.totp_secret_enc, TOTP_AAD);
  const lastStep = user.totp_last_step === null ? null : Number(user.totp_last_step);
  const step = verifyTotp(secret, code.replace(/\s/g, ''), lastStep);
  if (step === null) {
    const lockedUntil = await registerFailure(user, 'bad_totp', meta);
    if (lockedUntil) throw lockedError(lockedUntil);
    throw unauthorized('Código de verificación incorrecto.', 'INVALID_MFA_CODE');
  }

  const enrolling = !user.totp_enabled;
  const token = await withTransaction(async (db) => {
    // Actualización condicional: impide reutilizar el mismo código en paralelo (anti-replay).
    const res = await db.query(
      `UPDATE users
          SET totp_enabled = true, totp_last_step = $2, failed_attempts = 0, locked_until = NULL, last_login_at = now()
        WHERE id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2)`,
      [user.id, step],
    );
    if (res.rowCount !== 1) throw unauthorized('Código de verificación ya utilizado.', 'INVALID_MFA_CODE');
    const newToken = await elevateSession(sessionId, db);
    if (enrolling) {
      await audit({ action: 'auth.mfa_enrolled', entityType: 'user', entityId: user.id, userId: user.id, userEmail: user.email, ...meta }, db);
    }
    await audit({ action: 'auth.login_success', entityType: 'user', entityId: user.id, userId: user.id, userEmail: user.email, ...meta }, db);
    return newToken;
  });
  return { token };
}

export async function changePassword(
  userId: string,
  sessionId: string,
  currentPassword: string,
  newPassword: string,
  meta: Meta,
): Promise<void> {
  const user = await loadUserById(userId);
  if (!user) throw unauthorized();
  if (!(await verifyPassword(user.password_hash, currentPassword))) {
    await audit({ action: 'auth.password_change_failed', entityType: 'user', entityId: user.id, userId: user.id, userEmail: user.email, ...meta });
    throw badRequest('La contraseña actual no es correcta.', 'INVALID_CURRENT_PASSWORD');
  }
  const errors = passwordPolicyErrors(newPassword, { email: user.email, name: user.full_name });
  if (errors.length) throw badRequest('La nueva contraseña no cumple la política.', 'WEAK_PASSWORD', errors);
  if (await verifyPassword(user.password_hash, newPassword)) {
    throw badRequest('La nueva contraseña debe ser distinta de la actual.', 'SAME_PASSWORD');
  }
  const hash = await hashPassword(newPassword);
  await withTransaction(async (db) => {
    await db.query(
      `UPDATE users SET password_hash = $2, must_change_password = false, password_changed_at = now() WHERE id = $1`,
      [userId, hash],
    );
    // Cierra las demás sesiones del usuario (posible compromiso de credenciales).
    await revokeUserSessions(userId, sessionId, db);
    await audit({ action: 'auth.password_changed', entityType: 'user', entityId: userId, userId, userEmail: user.email, ...meta }, db);
  });
}

/** Reinicia el 2FA de un usuario (administrador o script de emergencia). */
export async function resetSecondFactor(targetUserId: string): Promise<void> {
  await withTransaction(async (db) => {
    await db.query(
      `UPDATE users SET totp_enabled = false, totp_secret_enc = NULL, totp_last_step = NULL WHERE id = $1`,
      [targetUserId],
    );
    await revokeUserSessions(targetUserId, undefined, db);
  });
  disconnectUser(targetUserId);
}
