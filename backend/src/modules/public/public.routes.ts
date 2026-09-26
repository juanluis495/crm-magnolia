import { Router, type NextFunction, type Request, type Response } from 'express';
import express from 'express';
import { z } from 'zod';
import { webFormOrigins } from '../../config/env.js';
import { forbidden } from '../../lib/errors.js';
import { publicFormLimiter } from '../../middleware/rateLimit.js';
import { requestMeta } from '../audit/audit.service.js';
import { currentPolicy, getConsentForm, submitConsent } from '../consent/consent.service.js';
import { INQUIRY_REASONS } from '../leads/constants.js';
import { captureFormLead } from '../leads/capture.service.js';

/** Endpoints públicos (sin sesión): formulario de contacto web y formulario seguro de consentimiento. */
export const publicRouter = Router();

/** CORS estricto solo para los orígenes del sitio web de la clínica, sin credenciales. */
function webFormCors(req: Request, res: Response, next: NextFunction) {
  const origin = req.get('origin');
  if (origin) {
    if (!webFormOrigins.includes(origin)) return next(forbidden('Origen no autorizado.', 'ORIGIN_NOT_ALLOWED'));
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Methods', 'POST');
    res.set('Access-Control-Allow-Headers', 'Content-Type');
    res.set('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') return void res.sendStatus(204);
  next();
}

const webLeadSchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    phone: z.string().trim().max(30).optional().or(z.literal('')),
    email: z.string().trim().toLowerCase().email().max(254).optional().or(z.literal('')),
    message: z.string().trim().max(1000).optional(),
    inquiryReason: z.enum(INQUIRY_REASONS).optional(),
    utm_source: z.string().trim().max(100).optional(),
    utm_medium: z.string().trim().max(100).optional(),
    utm_campaign: z.string().trim().max(200).optional(),
    // Campo trampa (honeypot): invisible para personas; si viene con valor, es un bot.
    website: z.string().max(200).optional(),
  })
  .refine((v) => Boolean(v.phone || v.email), { message: 'Indica un teléfono o un correo.', path: ['phone'] });

publicRouter.options('/web-leads', webFormCors);
publicRouter.post(
  '/web-leads',
  publicFormLimiter,
  webFormCors,
  express.urlencoded({ extended: false, limit: '32kb' }),
  async (req, res) => {
    const body = webLeadSchema.parse(req.body);
    if (!body.website) {
      await captureFormLead({
        channel: 'web',
        kind: 'web',
        fullName: body.name,
        phone: body.phone || null,
        email: body.email || null,
        message: body.message ?? null,
        inquiryReason: body.inquiryReason ?? null,
        campaign: body.utm_campaign ?? null,
        sourceDetail: {
          utm: { source: body.utm_source, medium: body.utm_medium, campaign: body.utm_campaign },
          origin: req.get('origin') ?? null,
        },
      });
    }
    res.status(202).json({ ok: true, message: 'Gracias por escribirnos. Te contactaremos pronto.' });
  },
);

publicRouter.get('/privacy-policy', async (_req, res) => {
  const p = await currentPolicy();
  res.json({ version: p.version, title: p.title, body: p.body, publishedAt: p.published_at });
});

const tokenSchema = z.string().max(200);

publicRouter.get('/consent/:token', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  res.json(await getConsentForm(tokenSchema.parse(req.params.token)));
});

const consentSchema = z.object({
  rut: z.string().trim().min(3).max(15),
  accept: z.boolean(),
  policyVersion: z.string().trim().max(10),
});

publicRouter.post('/consent/:token', publicFormLimiter, async (req, res) => {
  const body = consentSchema.parse(req.body);
  await submitConsent(tokenSchema.parse(req.params.token), body, requestMeta(req));
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true });
});
