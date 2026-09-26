import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { auditReq, listAudit, verifyAuditChain } from './audit.service.js';

/** Consulta del registro de auditoría (HU13). Solo administradores. */
export const auditRouter = Router();
auditRouter.use(requireAuth(), requirePermission('audit:read'));

const schema = z.object({
  action: z.string().trim().max(60).optional(),
  userId: z.uuid().optional(),
  entityType: z.string().trim().max(40).optional(),
  entityId: z.string().trim().max(60).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().regex(/^\d{1,19}$/).optional(),
});

auditRouter.get('/', async (req, res) => {
  const { cursor, ...f } = schema.parse(req.query);
  const result = await listAudit({ ...f, beforeId: cursor });
  if (!cursor) await auditReq(req, 'audit.view', null, null, { filters: Object.keys(req.query) });
  res.json({
    nextCursor: result.nextCursor,
    items: result.rows.map((r) => ({
      id: Number(r.id),
      seq: r.seq === null ? null : Number(r.seq),
      occurredAt: r.occurred_at,
      userId: r.user_id,
      userEmail: r.user_email,
      action: r.action,
      entityType: r.entity_type,
      entityId: r.entity_id,
      ip: r.ip,
      userAgent: r.user_agent,
      metadata: r.metadata,
    })),
  });
});

auditRouter.get('/verify', async (req, res) => {
  const result = await verifyAuditChain();
  await auditReq(req, 'audit.verified', null, null, { ok: result.ok, checked: result.checked });
  res.json(result);
});
