import { Router } from 'express';
import { z } from 'zod';
import { query, queryOne } from '../../db/pool.js';
import { conflict, notFound } from '../../lib/errors.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { auditReq } from '../audit/audit.service.js';

/**
 * Inversión publicitaria mensual por campaña (ingreso manual). Es la base del CPA y el ROAS
 * del dashboard: la campaña se cruza con la de los leads sin distinguir mayúsculas.
 */
export const adSpendRouter = Router();
adSpendRouter.use(requireAuth(), requirePermission('marketing:manage'));

interface AdSpendRow {
  id: string;
  month: string;
  campaign: string;
  amount: number;
  updated_at: Date;
  created_by_name: string | null;
}

const SELECT = `
  SELECT s.id, to_char(s.month, 'YYYY-MM') AS month, s.campaign, s.amount, s.updated_at, u.full_name AS created_by_name
    FROM ad_spend s
    LEFT JOIN users u ON u.id = s.created_by`;

function toDto(r: AdSpendRow) {
  return { id: r.id, month: r.month, campaign: r.campaign, amount: r.amount, updatedAt: r.updated_at, createdByName: r.created_by_name };
}

const schema = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Mes inválido (AAAA-MM).'),
  campaign: z.string().trim().min(1).max(200),
  amount: z.number().int().min(0).max(1_000_000_000),
});

const DUPLICATE_MSG = 'Ya hay inversión registrada para esa campaña en ese mes: edítala en la lista.';

/** Traduce la violación del índice único (mes + campaña) a un 409 con un mensaje claro. */
async function uniqueOrConflict<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw conflict(DUPLICATE_MSG, 'AD_SPEND_EXISTS');
    throw e;
  }
}

adSpendRouter.get('/', async (_req, res) => {
  const rows = await query<AdSpendRow>(`${SELECT} ORDER BY s.month DESC, lower(s.campaign) LIMIT 1000`);
  res.json({ items: rows.map(toDto) });
});

// Nombres de campaña ya conocidos (leads recientes e inversión registrada), para escribirlos igual.
adSpendRouter.get('/campaigns', async (_req, res) => {
  const rows = await query<{ campaign: string }>(
    `SELECT DISTINCT ON (lower(campaign)) campaign
       FROM (SELECT btrim(campaign) AS campaign, created_at AS at FROM leads
              WHERE campaign IS NOT NULL AND btrim(campaign) <> '' AND created_at > now() - interval '18 months'
             UNION ALL
             SELECT btrim(campaign), updated_at FROM ad_spend) c
      ORDER BY lower(campaign), at DESC`,
  );
  res.json({ items: rows.map((r) => r.campaign).sort((a, b) => a.localeCompare(b, 'es')) });
});

adSpendRouter.post('/', async (req, res) => {
  const b = schema.parse(req.body);
  const row = await uniqueOrConflict(() =>
    queryOne<{ id: string }>(
      `INSERT INTO ad_spend (month, campaign, amount, created_by) VALUES (($1 || '-01')::date, $2, $3, $4) RETURNING id`,
      [b.month, b.campaign, b.amount, req.auth!.userId],
    ),
  );
  await auditReq(req, 'ad_spend.created', 'ad_spend', row!.id, { month: b.month, campaign: b.campaign });
  res.status(201).json({ item: toDto((await queryOne<AdSpendRow>(`${SELECT} WHERE s.id = $1`, [row!.id]))!) });
});

adSpendRouter.put('/:id', async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const b = schema.parse(req.body);
  const row = await uniqueOrConflict(() =>
    queryOne<{ id: string }>(
      `UPDATE ad_spend SET month = ($2 || '-01')::date, campaign = $3, amount = $4 WHERE id = $1 RETURNING id`,
      [id, b.month, b.campaign, b.amount],
    ),
  );
  if (!row) throw notFound();
  await auditReq(req, 'ad_spend.updated', 'ad_spend', id, { month: b.month, campaign: b.campaign });
  res.json({ item: toDto((await queryOne<AdSpendRow>(`${SELECT} WHERE s.id = $1`, [id]))!) });
});

adSpendRouter.delete('/:id', async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const row = await queryOne(`DELETE FROM ad_spend WHERE id = $1 RETURNING id`, [id]);
  if (!row) throw notFound();
  await auditReq(req, 'ad_spend.deleted', 'ad_spend', id);
  res.json({ ok: true });
});
