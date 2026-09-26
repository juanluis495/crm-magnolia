import { Router } from 'express';
import { z } from 'zod';
import { actorFrom, requireAuth, requirePermission } from '../../middleware/auth.js';
import { listFollowups, updateFollowup } from './followups.service.js';

export const followupsRouter = Router();
followupsRouter.use(requireAuth(), requirePermission('followups:manage'));

const listSchema = z.object({
  scope: z.enum(['mine', 'all']).default('mine'),
  status: z.enum(['pendiente', 'completado', 'cancelado']).optional(),
  leadId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

followupsRouter.get('/', async (req, res) => {
  const f = listSchema.parse(req.query);
  const items = await listFollowups({
    userId: f.scope === 'mine' ? req.auth!.userId : undefined,
    leadId: f.leadId,
    status: f.status,
    limit: f.limit,
  });
  res.json({ items });
});

const patchSchema = z.object({
  status: z.enum(['pendiente', 'completado', 'cancelado']).optional(),
  dueAt: z.coerce.date().optional(),
  note: z.string().trim().min(1).max(500).optional(),
  assignedTo: z.uuid().nullable().optional(),
});

followupsRouter.patch('/:id', async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const item = await updateFollowup(id, patchSchema.parse(req.body), actorFrom(req));
  res.json({ item });
});
