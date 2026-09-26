import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { safeEqual } from '../lib/crypto.js';
import { AppError, forbidden, unauthorized } from '../lib/errors.js';
import { auditReq } from '../modules/audit/audit.service.js';
import { permissionsFor, type Permission } from '../modules/auth/permissions.js';
import type { Actor } from '../modules/auth/types.js';
import {
  clearSessionCookie,
  findSessionByToken,
  SESSION_COOKIE,
  touchSession,
} from '../modules/auth/session.service.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

interface AuthOptions {
  /** Permite sesiones que aún no completan el segundo factor (rutas de 2FA). */
  allowPendingMfa?: boolean;
  /** Permite continuar aunque el usuario deba cambiar su contraseña. */
  allowPasswordChange?: boolean;
}

/**
 * Autenticación por cookie de sesión + verificación CSRF (token sincronizado
 * enviado en la cabecera X-CSRF-Token para todo método que modifica estado).
 */
export function requireAuth(opts: AuthOptions = {}): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    const token = req.cookies?.[SESSION_COOKIE] as string | undefined;
    if (!token) return next(unauthorized());

    const s = await findSessionByToken(token);
    if (!s) {
      clearSessionCookie(res);
      return next(unauthorized('Tu sesión expiró. Vuelve a iniciar sesión.', 'SESSION_EXPIRED'));
    }

    if (!SAFE_METHODS.has(req.method)) {
      const header = req.get('x-csrf-token') ?? '';
      if (!header || !safeEqual(header, s.csrf_token)) {
        return next(new AppError(403, 'CSRF_INVALID', 'Token CSRF inválido. Recarga la página.'));
      }
    }

    if (!s.mfa_verified && !opts.allowPendingMfa) {
      return next(unauthorized('Debes completar la verificación en dos pasos.', 'MFA_REQUIRED'));
    }
    if (s.mfa_verified && s.must_change_password && !opts.allowPasswordChange) {
      return next(forbidden('Debes cambiar tu contraseña antes de continuar.', 'PASSWORD_CHANGE_REQUIRED'));
    }

    req.auth = {
      sessionId: s.session_id,
      userId: s.user_id,
      email: s.email,
      fullName: s.full_name,
      role: s.role,
      permissions: new Set(permissionsFor(s.role)),
      mfaVerified: s.mfa_verified,
      totpEnabled: s.totp_enabled,
      mustChangePassword: s.must_change_password,
      csrfToken: s.csrf_token,
    };
    await touchSession(s.session_id);
    next();
  };
}

/** Exige al menos uno de los permisos indicados. Los intentos denegados quedan auditados. */
export function requirePermission(...perms: Permission[]): RequestHandler {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const auth = req.auth;
    if (!auth) return next(unauthorized());
    if (perms.some((p) => auth.permissions.has(p))) return next();
    await auditReq(req, 'access.denied', 'route', null, {
      method: req.method,
      path: req.baseUrl + req.route?.path,
      required: perms,
    });
    next(forbidden());
  };
}

export function can(req: Request, perm: Permission): boolean {
  return req.auth?.permissions.has(perm) ?? false;
}

/** Identidad del usuario que ejecuta la acción, para servicios y auditoría. */
export function actorFrom(req: Request): Actor {
  return { userId: req.auth!.userId, email: req.auth!.email, ip: req.ip ?? null, userAgent: req.get('user-agent') ?? null };
}
