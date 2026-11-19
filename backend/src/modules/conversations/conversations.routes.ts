import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { assertDayRange, dayRangeQuery } from '../../lib/dateRange.js';
import { actorFrom, requireAuth, requirePermission } from '../../middleware/auth.js';
import { emitToInbox } from '../../realtime/io.js';
import { auditReq } from '../audit/audit.service.js';
import { CHANNELS } from '../leads/constants.js';
import { getConversationSummary, listConversations, listMessages } from './conversations.service.js';
import { sendMessage } from './messaging.service.js';

/** Bandeja omnicanal (RF1, HU01, HU02). */
export const conversationsRouter = Router();
conversationsRouter.use(requireAuth(), requirePermission('inbox:read'));

const listSchema = z.object({
  channel: z.enum(CHANNELS).optional(),
  q: z.string().trim().max(100).optional(),
  unread: z.enum(['true', 'false']).optional(),
  leadId: z.uuid().optional(),
  // Rango por fecha del último mensaje (días de Chile, ambos incluidos).
  ...dayRangeQuery,
  limit: z.coerce.number().int().min(1).max(100).default(40),
  cursor: z.string().max(300).optional(),
});

conversationsRouter.get('/', async (req, res) => {
  const f = listSchema.parse(req.query);
  assertDayRange(f.from, f.to);
  const page = await listConversations({ ...f, unreadOnly: f.unread === 'true' });
  res.json(page);
});

conversationsRouter.get('/:id', async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  res.json({ conversation: await getConversationSummary(id) });
});

const messagesSchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(300).optional(),
});

conversationsRouter.get('/:id/messages', async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const { limit, cursor } = messagesSchema.parse(req.query);
  await getConversationSummary(id); // 404 si no existe
  const page = await listMessages(id, limit, cursor);
  if (!cursor) await auditReq(req, 'conversation.view', 'conversation', id);
  res.json(page);
});

conversationsRouter.post('/:id/read', async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  await pool.query(`UPDATE conversations SET unread_count = 0 WHERE id = $1`, [id]);
  emitToInbox('conversation:read', { id });
  res.json({ ok: true });
});

const sendSchema = z.object({ body: z.string().min(1).max(4000) });

conversationsRouter.post('/:id/messages', requirePermission('inbox:reply'), async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const { body } = sendSchema.parse(req.body);
  const message = await sendMessage(id, body, actorFrom(req));
  res.status(201).json({ message });
});
