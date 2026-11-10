import cookieParser from 'cookie-parser';
import express, { type Request } from 'express';
import helmet from 'helmet';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pinoHttp } from 'pino-http';
import { env } from './config/env.js';
import { pool } from './db/pool.js';
import { notFound } from './lib/errors.js';
import { logger } from './lib/logger.js';
import { errorHandler } from './middleware/error.js';
import { apiLimiter } from './middleware/rateLimit.js';
import { auditRouter } from './modules/audit/audit.routes.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { conversationsRouter } from './modules/conversations/conversations.routes.js';
import { dashboardRouter } from './modules/dashboard/dashboard.routes.js';
import { followupsRouter } from './modules/followups/followups.routes.js';
import { dentalinkRouter, leadsRouter } from './modules/leads/leads.routes.js';
import { adSpendRouter } from './modules/marketing/adSpend.routes.js';
import { mediaRouter } from './modules/media/media.routes.js';
import { notificationsRouter } from './modules/notifications/notifications.routes.js';
import { privacyRouter } from './modules/privacy/privacy.routes.js';
import { publicRouter } from './modules/public/public.routes.js';
import { quickRepliesRouter } from './modules/quickReplies/quickReplies.routes.js';
import { simulatorRouter } from './modules/simulator/simulator.routes.js';
import { staffRouter, usersRouter } from './modules/users/users.routes.js';
import { webhooksRouter } from './modules/webhooks/webhooks.routes.js';

function parseTrustProxy(v: string): boolean | number | string {
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}

/** URL sin query string ni tokens: las búsquedas y enlaces de consentimiento contienen datos personales. */
function safeUrl(url: string): string {
  return url.split('?')[0].replace(/\/consent\/[^/]+/, '/consent/[REDACTED]');
}

export function createApp() {
  const app = express();
  app.set('trust proxy', parseTrustProxy(env.TRUST_PROXY));
  app.disable('x-powered-by');

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          'default-src': ["'self'"],
          'script-src': ["'self'"],
          'style-src': ["'self'", "'unsafe-inline'"],
          'img-src': ["'self'", 'data:'],
          'connect-src': ["'self'"],
          'font-src': ["'self'", 'data:'],
          'object-src': ["'none'"],
          'frame-ancestors': ["'none'"],
          'base-uri': ["'self'"],
          'form-action': ["'self'"],
          'upgrade-insecure-requests': env.NODE_ENV === 'production' ? [] : null,
        },
      },
      strictTransportSecurity: env.NODE_ENV === 'production' ? { maxAge: 31_536_000, includeSubDomains: true } : false,
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      crossOriginEmbedderPolicy: false,
    }),
  );
  app.use((_req, res, next) => {
    res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    next();
  });

  app.use(
    pinoHttp({
      logger,
      autoLogging: { ignore: (req) => req.url === '/api/health' },
      serializers: {
        req: (req: { id: unknown; method: string; url: string }) => ({ id: req.id, method: req.method, url: safeUrl(req.url) }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
    }),
  );

  // Se conserva el cuerpo crudo para verificar la firma HMAC de los webhooks de Meta.
  app.use(
    express.json({
      limit: '256kb',
      verify: (req, _res, buf) => {
        (req as Request).rawBody = buf;
      },
    }),
  );
  app.use(cookieParser());

  app.get('/api/health', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok', role: env.PROCESS_ROLE });
    } catch {
      res.status(503).json({ status: 'degraded' });
    }
  });

  // Webhooks y formularios públicos tienen sus propios límites.
  app.use('/api/webhooks', webhooksRouter);
  app.use('/api/public', publicRouter);

  app.use('/api', apiLimiter, (_req, res, next) => {
    // Respuestas con datos personales: no se guardan en caché del navegador ni de proxies.
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use('/api/auth', authRouter);
  app.use('/api/users', usersRouter);
  app.use('/api/staff', staffRouter);
  app.use('/api/leads', leadsRouter);
  app.use('/api/dentalink', dentalinkRouter);
  app.use('/api/conversations', conversationsRouter);
  app.use('/api/media', mediaRouter);
  app.use('/api/followups', followupsRouter);
  app.use('/api/notifications', notificationsRouter);
  app.use('/api/quick-replies', quickRepliesRouter);
  app.use('/api/dashboard', dashboardRouter);
  app.use('/api/ad-spend', adSpendRouter);
  app.use('/api/audit', auditRouter);
  app.use('/api/privacy', privacyRouter);
  app.use('/api/dev', simulatorRouter);
  app.use('/api', (_req, _res, next) => next(notFound('Ruta no encontrada')));

  // En producción el backend sirve el frontend compilado (mismo origen => cookies SameSite=Strict).
  if (env.SERVE_FRONTEND) {
    const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../frontend/dist');
    if (existsSync(dist)) {
      app.use(express.static(dist, { index: false, maxAge: '1h', setHeaders: (res, file) => {
        if (file.includes(`${path.sep}assets${path.sep}`)) res.set('Cache-Control', 'public, max-age=31536000, immutable');
      } }));
      app.get(/^\/(?!api\/|socket\.io\/).*/, (_req, res) => {
        res.set('Cache-Control', 'no-cache');
        res.sendFile(path.join(dist, 'index.html'));
      });
    } else {
      logger.warn({ dist }, 'SERVE_FRONTEND=true pero no existe el build del frontend');
    }
  }

  app.use(errorHandler);
  return app;
}
