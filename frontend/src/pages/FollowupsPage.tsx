import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarClock, Check, X } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { ChannelBadge, StatusBadge } from '../components/badges';
import { useToast } from '../components/toast';
import { Button, cx, EmptyState, PageHeader, Spinner } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { fmtDateTime, timeAgo } from '../lib/format';
import type { Followup } from '../lib/types';

export function FollowupsPage() {
  const [scope, setScope] = useState<'mine' | 'all'>('mine');
  const [status, setStatus] = useState<'pendiente' | 'completado' | ''>('pendiente');
  const qc = useQueryClient();
  const toast = useToast();
  const { data, isLoading } = useQuery({
    queryKey: ['followups', scope, status],
    queryFn: () => api<{ items: Followup[] }>('/followups', { query: { scope, status } }).then((r) => r.items),
    refetchInterval: 60_000,
  });
  const update = useMutation({
    mutationFn: (v: { id: string; status: Followup['status'] }) => api(`/followups/${v.id}`, { method: 'PATCH', body: { status: v.status } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['followups'] }),
    onError: (e) => toast({ tone: 'error', title: 'No se pudo actualizar', body: errorMessage(e) }),
  });
  const overdue = data?.filter((f) => f.overdue).length ?? 0;

  return (
    <div className="mx-auto max-w-5xl p-4 sm:p-6">
      <PageHeader
        title="Seguimientos"
        description={overdue ? `${overdue} seguimiento(s) vencido(s): contacta a estos leads hoy.` : 'Recordatorios para no perder a quienes aún no agendan.'}
        actions={
          <>
            <select className="input w-auto" value={scope} onChange={(e) => setScope(e.target.value as 'mine' | 'all')} aria-label="Responsable">
              <option value="mine">Asignados a mí</option>
              <option value="all">Todos</option>
            </select>
            <select className="input w-auto" value={status} onChange={(e) => setStatus(e.target.value as 'pendiente' | 'completado' | '')} aria-label="Estado">
              <option value="pendiente">Pendientes</option>
              <option value="completado">Completados</option>
              <option value="">Todos</option>
            </select>
          </>
        }
      />
      <div className="card overflow-hidden">
        {isLoading ? (
          <Spinner className="py-12" />
        ) : !data?.length ? (
          <EmptyState icon={<CalendarClock className="size-5" />} title="No hay seguimientos">
            Prográmalos desde la bandeja o la ficha de cada lead.
          </EmptyState>
        ) : (
          <ul className="divide-y divide-stone-100">
            {data.map((f) => (
              <li key={f.id} className={cx('flex flex-wrap items-center gap-3 px-4 py-3', f.overdue && 'bg-red-50/50')}>
                <div className="w-36 shrink-0">
                  <p className={cx('text-sm font-medium', f.overdue ? 'text-red-700' : 'text-stone-900')}>{fmtDateTime(f.dueAt)}</p>
                  <p className="text-xs text-stone-500">{f.overdue ? `Vencido ${timeAgo(f.dueAt)}` : timeAgo(f.dueAt)}</p>
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link to={`/leads/${f.leadId}`} className="text-sm font-medium text-brand-800 hover:underline">
                      {f.leadName ?? 'Lead sin nombre'}
                    </Link>
                    <ChannelBadge channel={f.leadChannel} compact />
                    <StatusBadge status={f.leadStatus} />
                  </div>
                  <p className={cx('mt-0.5 text-sm text-stone-600', f.status !== 'pendiente' && 'line-through')}>{f.note}</p>
                  <p className="text-xs text-stone-400">Responsable: {f.assignedToName ?? 'Sin asignar'}</p>
                </div>
                {f.status === 'pendiente' && (
                  <div className="flex gap-1">
                    <Button size="sm" variant="secondary" icon={<Check className="size-4" />} onClick={() => update.mutate({ id: f.id, status: 'completado' })}>
                      Completar
                    </Button>
                    <Button size="sm" variant="ghost" icon={<X className="size-4" />} onClick={() => update.mutate({ id: f.id, status: 'cancelado' })} aria-label="Cancelar seguimiento" />
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
