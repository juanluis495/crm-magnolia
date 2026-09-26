import { Router } from 'express';
import { z } from 'zod';
import { query, queryOne } from '../../db/pool.js';
import { notFound } from '../../lib/errors.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { auditReq } from '../audit/audit.service.js';

/** Respuestas rápidas para preguntas frecuentes (RF10, HU03): se insertan escribiendo "/atajo". */
export const quickRepliesRouter = Router();
quickRepliesRouter.use(requireAuth());

function toDto(r: Record<string, unknown>) {
  return { id: r.id, shortcut: r.shortcut, title: r.title, body: r.body, isActive: r.is_active, updatedAt: r.updated_at };
}

quickRepliesRouter.get('/', requirePermission('quick_replies:use', 'quick_replies:manage'), async (req, res) => {
  const all = req.query.all === 'true' && req.auth!.permissions.has('quick_replies:manage');
  const rows = await query(
    `SELECT id, shortcut, title, body, is_active, updated_at FROM quick_replies ${all ? '' : 'WHERE is_active'} ORDER BY shortcut`,
  );
  res.json({ items: rows.map(toDto) });
});

const schema = z.object({
  shortcut: z
    .string()
    .trim()
    .toLowerCase()
    .transform((s) => (s.startsWith('/') ? s : `/${s}`))
    .pipe(z.string().regex(/^\/[a-z0-9_-]{2,30}$/, 'Usa letras minúsculas, números, guion o guion bajo (2-30)')),
  title: z.string().trim().min(1).max(80),
  body: z.string().trim().min(1).max(2000),
  isActive: z.boolean().default(true),
});

quickRepliesRouter.post('/', requirePermission('quick_replies:manage'), async (req, res) => {
  const b = schema.parse(req.body);
  const row = await queryOne(
    `INSERT INTO quick_replies (shortcut, title, body, is_active, created_by) VALUES ($1, $2, $3, $4, $5)
     RETURNING id, shortcut, title, body, is_active, updated_at`,
    [b.shortcut, b.title, b.body, b.isActive, req.auth!.userId],
  );
  await auditReq(req, 'quick_reply.created', 'quick_reply', row!.id as string);
  res.status(201).json({ item: toDto(row!) });
});

quickRepliesRouter.put('/:id', requirePermission('quick_replies:manage'), async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const b = schema.parse(req.body);
  const row = await queryOne(
    `UPDATE quick_replies SET shortcut = $2, title = $3, body = $4, is_active = $5 WHERE id = $1
     RETURNING id, shortcut, title, body, is_active, updated_at`,
    [id, b.shortcut, b.title, b.body, b.isActive],
  );
  if (!row) throw notFound();
  await auditReq(req, 'quick_reply.updated', 'quick_reply', id);
  res.json({ item: toDto(row) });
});

quickRepliesRouter.delete('/:id', requirePermission('quick_replies:manage'), async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const row = await queryOne(`DELETE FROM quick_replies WHERE id = $1 RETURNING id`, [id]);
  if (!row) throw notFound();
  await auditReq(req, 'quick_reply.deleted', 'quick_reply', id);
  res.json({ ok: true });
});
