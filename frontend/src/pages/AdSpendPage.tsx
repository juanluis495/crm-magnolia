import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, Trash2, Wallet } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { useToast } from '../components/toast';
import { Alert, Button, EmptyState, Field, Modal, PageHeader, Spinner } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { fmtCLP, fmtMonth, formatAmountInput, parseAmountInput, todayChile } from '../lib/format';
import type { AdSpend } from '../lib/types';

/**
 * Inversión publicitaria mensual por campaña. El dashboard la usa para calcular el CPA
 * (inversión / citas) y el ROAS (monto de tratamientos / inversión).
 */

interface Draft {
  id?: string;
  month: string;
  campaign: string;
  amount: string; // con separador de miles, tal como se ve en el input
}

function addMonths(ym: string, n: number): string {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y!, m! - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}

export function AdSpendPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const thisMonth = todayChile().slice(0, 7);
  const [editing, setEditing] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: ['ad-spend'],
    queryFn: () => api<{ items: AdSpend[] }>('/ad-spend').then((r) => r.items),
  });
  const campaigns = useQuery({
    queryKey: ['ad-spend', 'campaigns'],
    queryFn: () => api<{ items: string[] }>('/ad-spend/campaigns').then((r) => r.items),
    enabled: Boolean(editing),
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['ad-spend'] });
    void qc.invalidateQueries({ queryKey: ['dashboard'] });
  };

  const save = useMutation({
    mutationFn: (v: Draft) => {
      const body = { month: v.month, campaign: v.campaign.trim(), amount: parseAmountInput(v.amount) ?? 0 };
      return v.id ? api(`/ad-spend/${v.id}`, { method: 'PUT', body }) : api('/ad-spend', { body });
    },
    onSuccess: () => {
      setEditing(null);
      refresh();
      toast({ tone: 'success', title: 'Inversión guardada' });
    },
    onError: (e) => setError(errorMessage(e)),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/ad-spend/${id}`, { method: 'DELETE' }),
    onSuccess: refresh,
    onError: (e) => toast({ tone: 'error', title: 'No se pudo eliminar', body: errorMessage(e) }),
  });

  // Agrupado por mes (la API ya viene ordenada del mes más reciente al más antiguo).
  const byMonth = useMemo(() => {
    const groups = new Map<string, AdSpend[]>();
    for (const s of data ?? []) groups.set(s.month, [...(groups.get(s.month) ?? []), s]);
    return [...groups.entries()];
  }, [data]);

  const monthOptions = useMemo(() => Array.from({ length: 26 }, (_, i) => addMonths(thisMonth, 1 - i)), [thisMonth]);

  function open(draft: Draft) {
    setError(null);
    setEditing(draft);
  }

  return (
    <div className="mx-auto max-w-4xl p-4 sm:p-6">
      <PageHeader
        title="Inversión publicitaria"
        description={
          <>
            Lo que se gastó en cada campaña por mes. Con estos montos, <Link to="/dashboard" className="text-brand-700 hover:underline">Métricas</Link> calcula
            el CPA (costo por cita) y el ROAS (retorno de la inversión).
          </>
        }
        actions={
          <Button icon={<Plus className="size-4" />} onClick={() => open({ month: thisMonth, campaign: '', amount: '' })}>
            Registrar inversión
          </Button>
        }
      />
      <div className="card">
        {isLoading ? (
          <Spinner className="py-12" />
        ) : !byMonth.length ? (
          <EmptyState icon={<Wallet className="size-5" />} title="Sin inversión registrada">
            Registra cuánto se gastó en cada campaña para ver el CPA y el ROAS en Métricas.
          </EmptyState>
        ) : (
          <div className="divide-y divide-stone-200">
            {byMonth.map(([month, items]) => (
              <section key={month} aria-label={fmtMonth(month)}>
                <div className="flex items-baseline justify-between bg-stone-50 px-4 py-2">
                  <h2 className="text-sm font-semibold text-stone-900 first-letter:uppercase">{fmtMonth(month)}</h2>
                  <p className="text-xs text-stone-500 tabular-nums">
                    Total: <span className="font-medium text-stone-800">{fmtCLP(items.reduce((acc, s) => acc + s.amount, 0))}</span>
                  </p>
                </div>
                <ul className="divide-y divide-stone-100">
                  {items.map((s) => (
                    <li key={s.id} className="flex items-center gap-3 px-4 py-2.5">
                      <p className="min-w-0 flex-1 truncate text-sm font-medium text-stone-900">{s.campaign}</p>
                      <p className="text-sm text-stone-800 tabular-nums">{fmtCLP(s.amount)}</p>
                      <div className="flex gap-1">
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={<Pencil className="size-4" />}
                          aria-label={`Editar ${s.campaign}`}
                          onClick={() => open({ id: s.id, month: s.month, campaign: s.campaign, amount: formatAmountInput(String(s.amount)) })}
                        />
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={<Trash2 className="size-4" />}
                          aria-label={`Eliminar ${s.campaign}`}
                          onClick={() => confirm(`¿Eliminar la inversión de «${s.campaign}» en ${fmtMonth(s.month)}?`) && remove.mutate(s.id)}
                        />
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
      </div>

      <Modal
        open={Boolean(editing)}
        onClose={() => setEditing(null)}
        title={editing?.id ? 'Editar inversión' : 'Registrar inversión'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setEditing(null)}>
              Cancelar
            </Button>
            <Button loading={save.isPending} disabled={!editing?.campaign.trim() || parseAmountInput(editing?.amount ?? '') === null} onClick={() => editing && save.mutate(editing)}>
              Guardar
            </Button>
          </>
        }
      >
        {editing && (
          <div className="space-y-3">
            {error && <Alert tone="error">{error}</Alert>}
            <Field label="Mes">
              {(id) => (
                <select id={id} className="input" value={editing.month} onChange={(e) => setEditing({ ...editing, month: e.target.value })}>
                  {!monthOptions.includes(editing.month) && <option value={editing.month}>{fmtMonth(editing.month)}</option>}
                  {monthOptions.map((m) => (
                    <option key={m} value={m}>
                      {fmtMonth(m)}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field label="Campaña" hint="Escríbela igual que aparece en los leads (sin importar mayúsculas) para que se crucen.">
              {(id) => (
                <>
                  <input
                    id={id}
                    className="input"
                    list="ad-spend-campaigns"
                    maxLength={200}
                    placeholder="Ej.: Evaluación gratis Octubre"
                    value={editing.campaign}
                    onChange={(e) => setEditing({ ...editing, campaign: e.target.value })}
                  />
                  <datalist id="ad-spend-campaigns">
                    {campaigns.data?.map((c) => <option key={c} value={c} />)}
                  </datalist>
                </>
              )}
            </Field>
            <Field label="Monto invertido (CLP)">
              {(id) => (
                <div className="relative">
                  <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-sm text-stone-500">$</span>
                  <input
                    id={id}
                    className="input pl-7 tabular-nums"
                    inputMode="numeric"
                    placeholder="0"
                    value={editing.amount}
                    onChange={(e) => setEditing({ ...editing, amount: formatAmountInput(e.target.value) })}
                  />
                </div>
              )}
            </Field>
          </div>
        )}
      </Modal>
    </div>
  );
}
