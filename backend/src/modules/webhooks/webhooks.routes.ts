import { Router } from 'express';
import { env } from '../../config/env.js';
import { queryOne, withTransaction } from '../../db/pool.js';
import { enqueue, runJobNow } from '../../jobs/queue.js';
import { hmacSha256Hex, safeEqual, sha256Hex } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { redactDeep } from '../../lib/redact.js';
import { webhookLimiter } from '../../middleware/rateLimit.js';
import { WEBHOOK_JOB } from './meta.processor.js';

/**
 * Webhooks de Meta (WhatsApp Cloud API, Messenger, Instagram, Lead Ads).
 * Seguridad:
 * - GET: verificación de suscripción con META_VERIFY_TOKEN (comparación en tiempo constante).
 * - POST: firma X-Hub-Signature-256 = HMAC-SHA256(cuerpo crudo, META_APP_SECRET). Sin firma válida => 401.
 * - El payload se redacta (RUT) ANTES de guardarse; se deduplica por hash del cuerpo.
 * - Evento y trabajo se guardan en la MISMA transacción y se responde 200 de inmediato (Meta exige
 *   respuesta rápida). Lo procesa cualquier worker disponible (NOTIFY lo despierta al instante),
 *   con reintentos automáticos: ningún mensaje se pierde aunque se caiga una instancia.
 */
export const webhooksRouter = Router();
webhooksRouter.use(webhookLimiter);

webhooksRouter.get('/meta', (req, res) => {
  const mode = String(req.query['hub.mode'] ?? '');
  const token = String(req.query['hub.verify_token'] ?? '');
  const challenge = String(req.query['hub.challenge'] ?? '');
  if (mode === 'subscribe' && env.META_VERIFY_TOKEN && token && safeEqual(token, env.META_VERIFY_TOKEN)) {
    res.type('text/plain').send(challenge.replace(/[^\w-]/g, '').slice(0, 200));
    return;
  }
  res.sendStatus(403);
});

export function isValidMetaSignature(rawBody: Buffer | undefined, header: string | undefined): boolean {
  if (!env.META_APP_SECRET || !rawBody || !header?.startsWith('sha256=')) return false;
  const expected = `sha256=${hmacSha256Hex(env.META_APP_SECRET, rawBody)}`;
  return safeEqual(expected, header);
}

webhooksRouter.post('/meta', async (req, res) => {
  if (!env.META_APP_SECRET) throw new AppError(503, 'WEBHOOK_NOT_CONFIGURED', 'Webhook no configurado.');
  if (!isValidMetaSignature(req.rawBody, req.get('x-hub-signature-256'))) {
    logger.warn({ ip: req.ip }, 'Webhook de Meta con firma inválida');
    throw new AppError(401, 'INVALID_SIGNATURE', 'Firma inválida.');
  }
  const { value: payload } = redactDeep(req.body);
  const jobId = await withTransaction(async (db) => {
    const row = await queryOne<{ id: string }>(
      `INSERT INTO webhook_events (source, payload, payload_hash) VALUES ('meta', $1, $2)
       ON CONFLICT (source, payload_hash) DO NOTHING RETURNING id::text`,
      [payload, sha256Hex(req.rawBody!)],
      db,
    );
    return row ? enqueue(WEBHOOK_JOB, { eventId: row.id }, { maxAttempts: 8 }, db) : null;
  });
  res.sendStatus(200);
  // Si este proceso también es worker, lo toma de inmediato (menor latencia en la bandeja).
  if (jobId && env.PROCESS_ROLE !== 'web') setImmediate(() => void runJobNow(jobId));
});
