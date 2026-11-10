import { useQuery } from '@tanstack/react-query';
import { ChartColumn } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis, type TooltipContentProps } from 'recharts';
import { useAuth } from '../auth/AuthContext';
import { ChannelBadge } from '../components/badges';
import { Alert, Card, cx, EmptyState, PageHeader, Spinner } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { addDays, CHANNEL_LABEL, fmtCLP, fmtDate, fmtRoas, LOST_REASON_LABEL, minutesLabel, todayChile } from '../lib/format';
import type { Channel, LeadStatus, LostReason } from '../lib/types';

/**
 * Dashboard (RF8, HU14). Reglas de visualización aplicadas:
 * - Cada gráfico es de una sola serie (color de marca validado, contraste >= 3:1): sin leyenda.
 * - Dos medidas de distinta escala (leads vs. % conversión) van en gráficos separados, nunca doble eje.
 * - Cuadrícula sólida y tenue; barras delgadas con extremos redondeados; tooltip al pasar el mouse.
 * - Los valores exactos están en tablas (vista accesible, no depende del color).
 */

const SERIES = '#96305e';
const GRID = '#e7e5e4';
const AXIS = '#78716c';

interface DashboardData {
  range: { from: string; to: string };
  totals: { leads: number; citas: number; perdidos: number; conversion: number; avg_response_min: number | null; median_response_min: number | null };
  byChannel: Array<{ channel: Channel; leads: number; citas: number; conversion: number; avg_response_min: number | null }>;
  lostReasons: Array<{ reason: LostReason; n: number }>;
  byCampaign: Array<{ campaign: string; channel: Channel; leads: number; citas: number; conversion: number }>;
  daily: Array<{ day: string; channel: Channel; n: number }>;
  statusNow: Partial<Record<LeadStatus, number>>;
  /** Solo campañas con inversión registrada en el período (montos en CLP). */
  marketing: CampaignReturn & { campaigns: Array<CampaignReturn & { campaign: string }> };
}

interface CampaignReturn {
  spend: number;
  leads: number;
  citas: number;
  revenue: number;
  cpa: number | null;
  roas: number | null;
}

const PRESETS = [
  { days: 7, label: '7 días' },
  { days: 30, label: '30 días' },
  { days: 90, label: '90 días' },
];

function StatTile({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="card px-4 py-3.5">
      <p className="text-xs font-medium text-stone-500">{label}</p>
      <p className="mt-1 text-2xl font-semibold tracking-tight text-stone-900 tabular-nums">{value}</p>
      {sub && <p className="mt-0.5 text-xs text-stone-500">{sub}</p>}
    </div>
  );
}

function ChartTooltip({ active, payload, label, format }: TooltipContentProps<number, string> & { format: (v: number) => string }) {
  if (!active || !payload?.length) return null;
  return (
    <div className="rounded-lg border border-stone-200 bg-white px-3 py-2 text-xs shadow-lg">
      <p className="font-medium text-stone-900">{label}</p>
      <p className="mt-0.5 text-stone-600 tabular-nums">{format(Number(payload[0]!.value))}</p>
    </div>
  );
}

const axisTick = { fontSize: 12, fill: AXIS };

function HorizontalBars({ data, format, domainMax }: { data: Array<{ name: string; value: number }>; format: (v: number) => string; domainMax?: number }) {
  const height = Math.max(120, data.length * 40 + 30);
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} layout="vertical" margin={{ top: 4, right: 48, bottom: 4, left: 4 }} barCategoryGap={10}>
        <CartesianGrid horizontal={false} stroke={GRID} />
        <XAxis type="number" tick={axisTick} axisLine={false} tickLine={false} tickFormatter={(v) => format(Number(v))} domain={[0, domainMax ?? 'auto']} allowDecimals={false} />
        <YAxis type="category" dataKey="name" tick={axisTick} axisLine={false} tickLine={false} width={120} />
        <Tooltip cursor={{ fill: '#f5f5f4' }} content={(p) => <ChartTooltip {...(p as TooltipContentProps<number, string>)} format={format} />} />
        <Bar isAnimationActive={false} dataKey="value" fill={SERIES} radius={[0, 4, 4, 0]} maxBarSize={18} label={{ position: 'right', fontSize: 12, fill: '#44403c', formatter: (v: unknown) => format(Number(v)) }} />
      </BarChart>
    </ResponsiveContainer>
  );
}

export function DashboardPage() {
  const { can } = useAuth();
  const today = todayChile();
  const [from, setFrom] = useState(addDays(today, -29));
  const [to, setTo] = useState(today);
  const { data, isLoading, error } = useQuery({
    queryKey: ['dashboard', from, to],
    queryFn: () => api<DashboardData>('/dashboard', { query: { from, to } }),
    enabled: Boolean(from && to && from <= to),
  });

  const daily = useMemo(() => {
    if (!data) return [];
    const totals = new Map<string, number>();
    for (const d of data.daily) totals.set(d.day, (totals.get(d.day) ?? 0) + d.n);
    const out: Array<{ day: string; label: string; value: number }> = [];
    for (let d = data.range.from; d <= data.range.to; d = addDays(d, 1)) {
      out.push({ day: d, label: fmtDate(`${d}T12:00:00`).replace(/\s\d{4}$/, ''), value: totals.get(d) ?? 0 });
    }
    return out;
  }, [data]);

  const activePreset = PRESETS.find((p) => to === today && from === addDays(today, -(p.days - 1)))?.days;

  return (
    <div className="mx-auto max-w-7xl p-4 sm:p-6">
      <PageHeader
        title="Métricas de captación"
        description="Leads creados en el período, su conversión a cita, el tiempo de primera respuesta y el retorno de la inversión publicitaria."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex rounded-lg border border-stone-300 bg-white p-0.5" role="group" aria-label="Rango rápido">
              {PRESETS.map((p) => (
                <button
                  key={p.days}
                  type="button"
                  onClick={() => {
                    setTo(today);
                    setFrom(addDays(today, -(p.days - 1)));
                  }}
                  className={cx('rounded-md px-2.5 py-1 text-xs font-medium', activePreset === p.days ? 'bg-brand-700 text-white' : 'text-stone-600 hover:bg-stone-100')}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <input type="date" className="input w-auto py-1.5" value={from} max={to} onChange={(e) => setFrom(e.target.value)} aria-label="Desde" />
            <span className="text-stone-400">–</span>
            <input type="date" className="input w-auto py-1.5" value={to} min={from} max={today} onChange={(e) => setTo(e.target.value)} aria-label="Hasta" />
          </div>
        }
      />

      {error && <Alert tone="error">{errorMessage(error)}</Alert>}
      {isLoading || !data ? (
        !error && <Spinner className="py-20" />
      ) : data.totals.leads === 0 ? (
        <div className="card">
          <EmptyState icon={<ChartColumn className="size-5" />} title="Sin leads en este período">
            Prueba con un rango de fechas más amplio.
          </EmptyState>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
            <StatTile label="Leads captados" value={data.totals.leads} sub={`${fmtDate(`${data.range.from}T12:00:00`)} – ${fmtDate(`${data.range.to}T12:00:00`)}`} />
            <StatTile label="Citas agendadas" value={data.totals.citas} sub="Llegaron a «Cita agendada»" />
            <StatTile label="Conversión a cita" value={`${data.totals.conversion.toLocaleString('es-CL')} %`} sub="Citas / leads" />
            <StatTile label="1ª respuesta (mediana)" value={minutesLabel(data.totals.median_response_min)} sub={`Promedio: ${minutesLabel(data.totals.avg_response_min)}`} />
            <StatTile label="Perdidos" value={data.totals.perdidos} sub={data.totals.leads ? `${Math.round((data.totals.perdidos / data.totals.leads) * 100)} % del total` : undefined} />
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <StatTile
              label="Inversión publicitaria"
              value={data.marketing.campaigns.length ? fmtCLP(data.marketing.spend) : '—'}
              sub={
                data.marketing.campaigns.length ? (
                  `${data.marketing.campaigns.length} campaña${data.marketing.campaigns.length === 1 ? '' : 's'} con inversión`
                ) : can('marketing:manage') ? (
                  <Link to="/inversion" className="text-brand-700 hover:underline">Registrar inversión</Link>
                ) : (
                  'Sin inversión registrada'
                )
              }
            />
            <StatTile
              label="CPA (costo por cita)"
              value={fmtCLP(data.marketing.cpa)}
              sub={data.marketing.campaigns.length ? `Inversión / ${data.marketing.citas} cita${data.marketing.citas === 1 ? '' : 's'} de esas campañas` : 'Inversión / citas'}
            />
            <StatTile
              label="ROAS (retorno)"
              value={fmtRoas(data.marketing.roas)}
              sub={data.marketing.campaigns.length ? `Ingresos ${fmtCLP(data.marketing.revenue)} / inversión` : 'Ingresos / inversión'}
            />
          </div>

          <div className="grid gap-4 lg:grid-cols-3">
            <Card title="Leads captados por día" className="lg:col-span-2">
              <ResponsiveContainer width="100%" height={240}>
                <BarChart data={daily} margin={{ top: 8, right: 8, bottom: 0, left: -16 }} barCategoryGap="20%">
                  <CartesianGrid vertical={false} stroke={GRID} />
                  <XAxis dataKey="label" tick={axisTick} axisLine={{ stroke: GRID }} tickLine={false} interval="preserveStartEnd" minTickGap={24} />
                  <YAxis tick={axisTick} axisLine={false} tickLine={false} allowDecimals={false} />
                  <Tooltip cursor={{ fill: '#f5f5f4' }} content={(p) => <ChartTooltip {...(p as TooltipContentProps<number, string>)} format={(v) => `${v} lead${v === 1 ? '' : 's'}`} />} />
                  <Bar isAnimationActive={false} dataKey="value" fill={SERIES} radius={[4, 4, 0, 0]} maxBarSize={18} />
                </BarChart>
              </ResponsiveContainer>
            </Card>
            <Card title="Motivos de pérdida">
              {data.lostReasons.length ? (
                <HorizontalBars data={data.lostReasons.map((r) => ({ name: LOST_REASON_LABEL[r.reason] ?? r.reason, value: r.n }))} format={(v) => String(v)} />
              ) : (
                <p className="py-8 text-center text-sm text-stone-500">Sin leads perdidos en el período.</p>
              )}
            </Card>
          </div>

          <Card title="Rendimiento por canal">
            <div className="grid gap-6 md:grid-cols-2">
              <div>
                <h3 className="mb-1 text-xs font-medium text-stone-500">Leads por canal</h3>
                <HorizontalBars data={data.byChannel.map((c) => ({ name: CHANNEL_LABEL[c.channel], value: c.leads }))} format={(v) => String(v)} />
              </div>
              <div>
                <h3 className="mb-1 text-xs font-medium text-stone-500">Conversión a cita por canal</h3>
                <HorizontalBars data={data.byChannel.map((c) => ({ name: CHANNEL_LABEL[c.channel], value: c.conversion }))} format={(v) => `${v.toLocaleString('es-CL')} %`} domainMax={100} />
              </div>
            </div>
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-sm">
                <caption className="sr-only">Métricas por canal</caption>
                <thead className="border-b border-stone-200 text-left text-xs text-stone-500">
                  <tr>
                    <th className="py-2 pr-3 font-medium">Canal</th>
                    <th className="px-3 py-2 text-right font-medium">Leads</th>
                    <th className="px-3 py-2 text-right font-medium">Citas</th>
                    <th className="px-3 py-2 text-right font-medium">Conversión</th>
                    <th className="py-2 pl-3 text-right font-medium">1ª respuesta prom.</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100 tabular-nums">
                  {data.byChannel.map((c) => (
                    <tr key={c.channel}>
                      <td className="py-2 pr-3">
                        <ChannelBadge channel={c.channel} />
                      </td>
                      <td className="px-3 py-2 text-right">{c.leads}</td>
                      <td className="px-3 py-2 text-right">{c.citas}</td>
                      <td className="px-3 py-2 text-right font-medium">{c.conversion.toLocaleString('es-CL')} %</td>
                      <td className="py-2 pl-3 text-right text-stone-600">{minutesLabel(c.avg_response_min)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          <Card
            title="Inversión y retorno por campaña"
            actions={can('marketing:manage') && <Link to="/inversion" className="text-sm font-medium text-brand-700 hover:underline">Registrar inversión</Link>}
          >
            {data.marketing.campaigns.length ? (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <caption className="sr-only">CPA y ROAS por campaña</caption>
                  <thead className="border-b border-stone-200 text-left text-xs text-stone-500">
                    <tr>
                      <th className="py-2 pr-3 font-medium">Campaña</th>
                      <th className="px-3 py-2 text-right font-medium">Inversión</th>
                      <th className="px-3 py-2 text-right font-medium">Leads</th>
                      <th className="px-3 py-2 text-right font-medium">Citas</th>
                      <th className="px-3 py-2 text-right font-medium">CPA</th>
                      <th className="px-3 py-2 text-right font-medium">Ingresos</th>
                      <th className="py-2 pl-3 text-right font-medium">ROAS</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100 tabular-nums">
                    {data.marketing.campaigns.map((c) => (
                      <tr key={c.campaign}>
                        <td className="py-2 pr-3 font-medium text-stone-900">{c.campaign}</td>
                        <td className="px-3 py-2 text-right">{fmtCLP(c.spend)}</td>
                        <td className="px-3 py-2 text-right">{c.leads}</td>
                        <td className="px-3 py-2 text-right">{c.citas}</td>
                        <td className="px-3 py-2 text-right font-medium">{fmtCLP(c.cpa)}</td>
                        <td className="px-3 py-2 text-right">{fmtCLP(c.revenue)}</td>
                        <td className="py-2 pl-3 text-right font-medium">{fmtRoas(c.roas)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className="mt-3 text-xs text-stone-500">
                  Solo campañas con inversión registrada. Si el período no cubre el mes completo, la inversión mensual se prorratea por días. Los ingresos son
                  los montos de tratamiento anotados en la ficha de cada lead.
                </p>
              </div>
            ) : (
              <p className="py-6 text-center text-sm text-stone-500">No hay inversión publicitaria registrada para este período.</p>
            )}
          </Card>

          <Card title="Campañas con más leads">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b border-stone-200 text-left text-xs text-stone-500">
                  <tr>
                    <th className="py-2 pr-3 font-medium">Campaña</th>
                    <th className="px-3 py-2 font-medium">Canal</th>
                    <th className="px-3 py-2 text-right font-medium">Leads</th>
                    <th className="px-3 py-2 text-right font-medium">Citas</th>
                    <th className="py-2 pl-3 text-right font-medium">Conversión</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100 tabular-nums">
                  {data.byCampaign.map((c) => (
                    <tr key={`${c.campaign}-${c.channel}`}>
                      <td className={cx('py-2 pr-3', c.campaign.startsWith('Directo') ? 'text-stone-500 italic' : 'font-medium text-stone-900')}>{c.campaign}</td>
                      <td className="px-3 py-2">
                        <ChannelBadge channel={c.channel} />
                      </td>
                      <td className="px-3 py-2 text-right">{c.leads}</td>
                      <td className="px-3 py-2 text-right">{c.citas}</td>
                      <td className="py-2 pl-3 text-right font-medium">{c.conversion.toLocaleString('es-CL')} %</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}
