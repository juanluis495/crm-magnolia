import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { pool } from '../../db/pool.js';
import { randomToken, sha256Hex } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { redactDeep } from '../../lib/redact.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { auditReq } from '../audit/audit.service.js';
import { INQUIRY_REASONS } from '../leads/constants.js';
import { captureFormLead } from '../leads/capture.service.js';
import { processMetaPayload } from '../webhooks/meta.processor.js';

/**
 * Simulador de mensajes entrantes para desarrollo y demostraciones.
 * Construye payloads con el MISMO formato de los webhooks de Meta y los pasa por
 * el mismo procesador (incluida la redacción de RUT). Deshabilitado en producción.
 */
export const simulatorRouter = Router();

simulatorRouter.use((_req, _res, next) => {
  if (!env.SIMULATOR_ENABLED || env.NODE_ENV === 'production') {
    return next(new AppError(404, 'NOT_FOUND', 'Recurso no encontrado'));
  }
  next();
});
simulatorRouter.use(requireAuth(), requirePermission('simulator:use'));

const schema = z.object({
  kind: z.enum(['message', 'lead_ad', 'web_form']),
  channel: z.enum(['whatsapp', 'instagram', 'facebook', 'web']),
  name: z.string().trim().min(1).max(120),
  phone: z.string().trim().max(30).optional(),
  email: z.string().trim().max(254).optional(),
  text: z.string().trim().max(2000).default(''),
  campaign: z.string().trim().max(200).optional(),
  inquiryReason: z.enum(INQUIRY_REASONS).optional(),
  /** Adjunta una foto de ejemplo (solo WhatsApp) para probar la recepción de adjuntos. */
  withImage: z.boolean().default(false),
});

simulatorRouter.post('/simulate', async (req, res) => {
  const b = schema.parse(req.body);
  const now = Math.floor(Date.now() / 1000);
  const mid = `sim.${randomToken(10)}`;

  if (b.kind === 'message') {
    let payload: Record<string, unknown>;
    if (b.channel === 'whatsapp') {
      const waId = (b.phone ?? '').replace(/\D/g, '') || `569${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
      payload = {
        object: 'whatsapp_business_account',
        entry: [
          {
            id: 'SIM',
            changes: [
              {
                field: 'messages',
                value: {
                  messaging_product: 'whatsapp',
                  contacts: [{ wa_id: waId, profile: { name: b.name } }],
                  messages: [
                    {
                      from: waId,
                      id: mid,
                      timestamp: String(now),
                      ...(b.withImage
                        ? { type: 'image', image: { id: `sim-${randomToken(8)}`, mime_type: 'image/png', caption: b.text || undefined } }
                        : { type: 'text', text: { body: b.text || 'Hola, quisiera información' } }),
                      ...(b.campaign ? { referral: { source_type: 'ad', source_id: 'SIM-AD', headline: b.campaign } } : {}),
                    },
                  ],
                },
              },
            ],
          },
        ],
      };
    } else if (b.channel === 'facebook' || b.channel === 'instagram') {
      const senderId = `sim-${sha256Hex(b.name).slice(0, 12)}`;
      payload = {
        object: b.channel === 'facebook' ? 'page' : 'instagram',
        entry: [
          {
            id: 'SIM',
            time: Date.now(),
            messaging: [
              {
                sender: { id: senderId },
                recipient: { id: 'PAGE' },
                timestamp: Date.now(),
                message: {
                  mid,
                  text: b.text || 'Hola, ¿cuánto cuesta la evaluación?',
                  ...(b.campaign ? { referral: { source: 'ADS', type: 'OPEN_THREAD', ad_id: 'SIM-AD', ads_context_data: { ad_title: b.campaign } } } : {}),
                },
              },
            ],
          },
        ],
      };
      // Los nombres de Messenger/IG se obtienen de Graph API en producción; aquí se asigna vía identidad.
    } else {
      throw new AppError(400, 'BAD_REQUEST', 'Para el canal web usa "web_form".');
    }
    await processMetaPayload(redactDeep(payload).value);
    if (b.channel !== 'whatsapp') {
      // Simula el nombre de perfil que entregaría Graph API.
      await pool.query(
        `UPDATE leads SET full_name = coalesce(full_name, $2)
          WHERE id = (SELECT lead_id FROM contact_identities WHERE channel = $1 AND external_id = $3)`,
        [b.channel, b.name, `sim-${sha256Hex(b.name).slice(0, 12)}`],
      );
    }
  } else if (b.kind === 'lead_ad') {
    if (b.channel !== 'facebook' && b.channel !== 'instagram') {
      throw new AppError(400, 'BAD_REQUEST', 'Los Lead Ads son de Facebook o Instagram.');
    }
    await captureFormLead({
      channel: b.channel,
      kind: 'lead_ad',
      submissionId: `sim${Date.now()}`,
      fullName: b.name,
      phone: b.phone ?? null,
      email: b.email ?? null,
      campaign: b.campaign ?? 'Campaña simulada',
      inquiryReason: b.inquiryReason ?? null,
      sourceDetail: { simulated: true },
    });
  } else {
    await captureFormLead({
      channel: 'web',
      kind: 'web',
      fullName: b.name,
      phone: b.phone ?? null,
      email: b.email ?? null,
      message: b.text,
      campaign: b.campaign ?? null,
      inquiryReason: b.inquiryReason ?? null,
      sourceDetail: { simulated: true },
    });
  }
  await auditReq(req, 'simulator.message', null, null, { kind: b.kind, channel: b.channel });
  res.json({ ok: true });
});
