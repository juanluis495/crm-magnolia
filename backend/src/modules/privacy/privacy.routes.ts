import { Router } from 'express';
import { z } from 'zod';
import { actorFrom, requireAuth, requirePermission } from '../../middleware/auth.js';
import { auditReq } from '../audit/audit.service.js';
import { exportLeadData, listPolicies, publishPolicy, suppressLead } from './privacy.service.js';

export const privacyRouter = Router();
privacyRouter.use(requireAuth(), requirePermission('privacy:manage'));

privacyRouter.get('/leads/:id/export', async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const data = await exportLeadData(id);
  await auditReq(req, 'privacy.lead_exported', 'lead', id);
  res.set('Cache-Control', 'no-store');
  res.set('Content-Disposition', `attachment; filename="datos-lead-${id}.json"`);
  res.json(data);
});

const suppressSchema = z.object({
  reason: z.enum(['solicitud_titular', 'oposicion', 'dato_erroneo', 'otro']),
  confirm: z.literal(true),
});

privacyRouter.post('/leads/:id/anonymize', async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const { reason } = suppressSchema.parse(req.body);
  await suppressLead(id, reason, actorFrom(req));
  res.json({ ok: true });
});

privacyRouter.get('/policies', async (_req, res) => {
  res.json({ items: await listPolicies() });
});

const policySchema = z.object({
  version: z.string().trim().regex(/^\d+\.\d+$/, 'Formato de versión: 1.0, 1.1, 2.0...'),
  title: z.string().trim().min(3).max(120),
  body: z.string().trim().min(50).max(20_000),
});

privacyRouter.post('/policies', async (req, res) => {
  await publishPolicy(policySchema.parse(req.body), actorFrom(req));
  res.status(201).json({ ok: true });
});
