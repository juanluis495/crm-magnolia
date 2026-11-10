import { Router } from 'express';
import { z } from 'zod';
import { query, queryOne } from '../../db/pool.js';
import { badRequest } from '../../lib/errors.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { auditReq } from '../audit/audit.service.js';

/**
 * Dashboard de métricas (RF8, HU14). Cohorte: leads creados en el rango
 * (fechas en hora de Chile). Una conversión = el lead llegó alguna vez a "cita agendada".
 *
 * CPA y ROAS solo consideran campañas con inversión registrada en el período:
 *   CPA  = inversión / citas de esas campañas
 *   ROAS = monto de tratamiento de sus leads / inversión
 * La inversión es mensual; si el rango cubre solo parte de un mes se prorratea por días.
 */
export const dashboardRouter = Router();
dashboardRouter.use(requireAuth(), requirePermission('dashboard:read'));

const TZ = 'America/Santiago';
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const rangeSchema = z.object({ from: dateStr, to: dateStr });

const COHORT = `
  WITH cohort AS (
    SELECT l.*,
           (l.status = 'cita_agendada' OR EXISTS (
              SELECT 1 FROM lead_status_history h WHERE h.lead_id = l.id AND h.to_status = 'cita_agendada')) AS converted,
           CASE WHEN l.first_response_at IS NOT NULL AND l.first_inbound_at IS NOT NULL
                THEN extract(epoch FROM (l.first_response_at - l.first_inbound_at)) / 60 END AS response_min
      FROM leads l
     WHERE l.created_at >= ($1::date)::timestamp AT TIME ZONE '${TZ}'
       AND l.created_at <  ($2::date + 1)::timestamp AT TIME ZONE '${TZ}'
  )`;

// Inversión por campaña en el rango: cada mes aporta (días del mes dentro del rango / días del mes).
const SPEND = `
  spend AS (
    SELECT lower(btrim(s.campaign)) AS key, min(btrim(s.campaign)) AS campaign,
           sum(s.amount::numeric
               * (least((s.month + interval '1 month')::date - 1, $2::date) - greatest(s.month, $1::date) + 1)
               / ((s.month + interval '1 month')::date - s.month)) AS spend
      FROM ad_spend s
     WHERE s.month <= $2::date AND (s.month + interval '1 month')::date > $1::date
     GROUP BY 1
  )`;

interface CampaignSpendRow {
  campaign: string;
  spend: number;
  leads: number;
  citas: number;
  revenue: number;
}

const cpaOf = (spend: number, citas: number) => (citas ? Math.round(spend / citas) : null);
const roasOf = (revenue: number, spend: number) => (spend ? Math.round((revenue / spend) * 100) / 100 : null);

dashboardRouter.get('/', async (req, res) => {
  const { from, to } = rangeSchema.parse(req.query);
  if (from > to) throw badRequest('La fecha "desde" debe ser anterior a "hasta".');
  const days = (Date.parse(to) - Date.parse(from)) / 86_400_000;
  if (days > 366) throw badRequest('El rango máximo es de un año.');
  const params = [from, to];

  const [totals, byChannel, lostReasons, byCampaign, daily, statusNow, campaignSpend] = await Promise.all([
    queryOne<{ leads: number; citas: number; perdidos: number; avg_response_min: number | null; median_response_min: number | null }>(
      `${COHORT}
       SELECT count(*)::int AS leads,
              count(*) FILTER (WHERE converted)::int AS citas,
              count(*) FILTER (WHERE status = 'perdido')::int AS perdidos,
              round(avg(response_min)::numeric, 1)::float AS avg_response_min,
              round((percentile_cont(0.5) WITHIN GROUP (ORDER BY response_min))::numeric, 1)::float AS median_response_min
         FROM cohort`,
      params,
    ),
    query<{ channel: string; leads: number; citas: number; avg_response_min: number | null }>(
      `${COHORT}
       SELECT channel, count(*)::int AS leads, count(*) FILTER (WHERE converted)::int AS citas,
              round(avg(response_min)::numeric, 1)::float AS avg_response_min
         FROM cohort GROUP BY channel ORDER BY leads DESC`,
      params,
    ),
    query<{ reason: string; n: number }>(
      `${COHORT}
       SELECT lost_reason AS reason, count(*)::int AS n FROM cohort
        WHERE status = 'perdido' GROUP BY lost_reason ORDER BY n DESC`,
      params,
    ),
    query<{ campaign: string; channel: string; leads: number; citas: number }>(
      `${COHORT}
       SELECT coalesce(campaign, 'Directo (sin campaña)') AS campaign, channel,
              count(*)::int AS leads, count(*) FILTER (WHERE converted)::int AS citas
         FROM cohort GROUP BY 1, 2 ORDER BY leads DESC LIMIT 15`,
      params,
    ),
    query<{ day: string; channel: string; n: number }>(
      `${COHORT}
       SELECT to_char(created_at AT TIME ZONE '${TZ}', 'YYYY-MM-DD') AS day, channel, count(*)::int AS n
         FROM cohort GROUP BY 1, 2 ORDER BY 1`,
      params,
    ),
    query<{ status: string; n: number }>(`${COHORT} SELECT status, count(*)::int AS n FROM cohort GROUP BY status`, params),
    query<CampaignSpendRow>(
      `${COHORT}, ${SPEND},
       perf AS (
         SELECT lower(btrim(campaign)) AS key, count(*)::int AS leads, count(*) FILTER (WHERE converted)::int AS citas,
                coalesce(sum(treatment_amount), 0)::float8 AS revenue
           FROM cohort WHERE campaign IS NOT NULL GROUP BY 1
       )
       SELECT s.campaign, round(s.spend)::float8 AS spend, coalesce(p.leads, 0)::int AS leads,
              coalesce(p.citas, 0)::int AS citas, coalesce(p.revenue, 0)::float8 AS revenue
         FROM spend s LEFT JOIN perf p USING (key)
        ORDER BY s.spend DESC, s.campaign`,
      params,
    ),
  ]);

  const conv = (citas: number, leads: number) => (leads ? Math.round((citas / leads) * 1000) / 10 : 0);
  const sum = (k: keyof Omit<CampaignSpendRow, 'campaign'>) => campaignSpend.reduce((acc, c) => acc + c[k], 0);
  const paid = { spend: sum('spend'), leads: sum('leads'), citas: sum('citas'), revenue: sum('revenue') };
  await auditReq(req, 'dashboard.view', null, null, { from, to });
  res.json({
    range: { from, to },
    totals: { ...totals!, conversion: conv(totals!.citas, totals!.leads) },
    byChannel: byChannel.map((c) => ({ ...c, conversion: conv(c.citas, c.leads) })),
    lostReasons,
    byCampaign: byCampaign.map((c) => ({ ...c, conversion: conv(c.citas, c.leads) })),
    daily,
    statusNow: Object.fromEntries(statusNow.map((s) => [s.status, s.n])),
    marketing: {
      ...paid,
      cpa: cpaOf(paid.spend, paid.citas),
      roas: roasOf(paid.revenue, paid.spend),
      campaigns: campaignSpend.map((c) => ({ ...c, cpa: cpaOf(c.spend, c.citas), roas: roasOf(c.revenue, c.spend) })),
    },
  });
});
