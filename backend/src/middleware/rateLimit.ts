import type { Request } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { env } from '../config/env.js';
import { PostgresRateLimitStore } from './pgRateLimitStore.js';

/**
 * Límites de tasa.
 * - Endpoints sensibles (login, 2FA, formularios públicos): almacén COMPARTIDO en
 *   PostgreSQL, para que el límite sea global aunque haya varias réplicas.
 * - Límite general de la API y webhooks: en memoria por réplica (protección básica
 *   de abuso; la defensa volumétrica real corresponde al borde: proxy/WAF).
 */

const common = {
  standardHeaders: 'draft-8' as const,
  legacyHeaders: false,
  skip: () => env.NODE_ENV === 'test',
  message: { error: { code: 'RATE_LIMITED', message: 'Demasiadas solicitudes. Intenta en unos minutos.' } },
};

const shared = (prefix: string) => (env.RATE_LIMIT_STORE === 'postgres' ? { store: new PostgresRateLimitStore(prefix) } : {});

export const apiLimiter = rateLimit({ ...common, windowMs: 60_000, limit: 600 });

/** Login: por IP + correo, para frenar fuerza bruta y relleno de credenciales. */
export const loginLimiter = rateLimit({
  ...common,
  ...shared('login'),
  windowMs: 15 * 60_000,
  limit: 20,
  keyGenerator: (req: Request) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.toLowerCase().slice(0, 254) : '';
    return `${ipKeyGenerator(req.ip ?? '')}|${email}`;
  },
});

export const mfaLimiter = rateLimit({ ...common, ...shared('mfa'), windowMs: 15 * 60_000, limit: 30 });

/** Formularios públicos (contacto web, consentimiento). */
export const publicFormLimiter = rateLimit({ ...common, ...shared('public'), windowMs: 60 * 60_000, limit: 20 });

export const webhookLimiter = rateLimit({ ...common, windowMs: 60_000, limit: 1200 });
