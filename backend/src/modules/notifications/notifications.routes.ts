import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middleware/auth.js';
import { listNotifications, markRead } from './notifications.service.js';

export const notificationsRouter = Router();
notificationsRouter.use(requireAuth());

notificationsRouter.get('/', async (req, res) => {
  res.json(await listNotifications(req.auth!.userId));
});

notificationsRouter.post('/read-all', async (req, res) => {
  await markRead(req.auth!.userId, 'all');
  res.json({ ok: true });
});

notificationsRouter.post('/:id/read', async (req, res) => {
  await markRead(req.auth!.userId, z.uuid().parse(req.params.id));
  res.json({ ok: true });
});
