import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { unauthorized } from '../../lib/errors.js';
import { requireAuth } from '../../middleware/auth.js';
import { loginLimiter, mfaLimiter } from '../../middleware/rateLimit.js';
import { disconnectSession } from '../../realtime/io.js';
import { auditReq, requestMeta } from '../audit/audit.service.js';
import { beginTotpSetup, changePassword, login, verifySecondFactor } from './auth.service.js';
import { permissionsFor, ROLE_LABELS } from './permissions.js';
import {
  clearSessionCookie,
  findSessionByToken,
  revokeSession,
  SESSION_COOKIE,
  setSessionCookie,
} from './session.service.js';

export const authRouter = Router();

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(128),
});

authRouter.post('/login', loginLimiter, async (req, res) => {
  const { email, password } = loginSchema.parse(req.body);
  const result = await login(email, password, requestMeta(req));
  setSessionCookie(res, result.token);
  res.json({ stage: result.stage, csrfToken: result.csrfToken });
});

/**
 * Estado de la sesión actual. Nunca responde 401 para que el frontend pueda
 * decidir qué pantalla mostrar (login, 2FA, cambio de contraseña o la app).
 */
authRouter.get('/session', async (req, res) => {
  const token = req.cookies?.[SESSION_COOKIE] as string | undefined;
  const s = token ? await findSessionByToken(token) : null;
  if (!s) {
    if (token) clearSessionCookie(res);
    res.json({ authenticated: false });
    return;
  }
  const stage = !s.mfa_verified
    ? s.totp_enabled
      ? 'mfa_required'
      : 'mfa_setup_required'
    : s.must_change_password
      ? 'password_change_required'
      : 'active';
  res.json({
    authenticated: true,
    stage,
    csrfToken: s.csrf_token,
    user:
      stage === 'mfa_required' || stage === 'mfa_setup_required'
        ? { email: s.email }
        : {
            id: s.user_id,
            email: s.email,
            fullName: s.full_name,
            role: s.role,
            roleLabel: ROLE_LABELS[s.role],
            permissions: permissionsFor(s.role),
          },
    config: {
      clinicName: env.CLINIC_NAME,
      simulatorEnabled: env.SIMULATOR_ENABLED && env.NODE_ENV !== 'production',
      channelsMode: env.CHANNELS_MODE,
      dentalinkMode: env.DENTALINK_MODE,
      idleMinutes: env.SESSION_IDLE_MINUTES,
    },
  });
});

authRouter.post('/2fa/setup', mfaLimiter, requireAuth({ allowPendingMfa: true }), async (req, res) => {
  if (req.auth!.mfaVerified) throw unauthorized('La sesión ya está verificada.');
  const setup = await beginTotpSetup(req.auth!.userId);
  res.json(setup);
});

const codeSchema = z.object({ code: z.string().trim().regex(/^\d{3}\s?\d{3}$/, 'El código tiene 6 dígitos') });

authRouter.post('/2fa/verify', mfaLimiter, requireAuth({ allowPendingMfa: true }), async (req, res) => {
  const { code } = codeSchema.parse(req.body);
  if (req.auth!.mfaVerified) {
    res.json({ ok: true });
    return;
  }
  const { token } = await verifySecondFactor(req.auth!.sessionId, req.auth!.userId, code, requestMeta(req));
  setSessionCookie(res, token);
  res.json({ ok: true });
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(1).max(128),
});

authRouter.post('/change-password', requireAuth({ allowPasswordChange: true }), async (req, res) => {
  const { currentPassword, newPassword } = changePasswordSchema.parse(req.body);
  await changePassword(req.auth!.userId, req.auth!.sessionId, currentPassword, newPassword, requestMeta(req));
  res.json({ ok: true });
});

authRouter.post('/logout', requireAuth({ allowPendingMfa: true, allowPasswordChange: true }), async (req, res) => {
  await revokeSession(req.auth!.sessionId);
  await auditReq(req, 'auth.logout', 'user', req.auth!.userId);
  disconnectSession(req.auth!.sessionId);
  clearSessionCookie(res);
  res.json({ ok: true });
});
