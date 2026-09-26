import { useInfiniteQuery, useMutation } from '@tanstack/react-query';
import { ScrollText, ShieldCheck, ShieldX } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { Alert, Button, EmptyState, PageHeader, Spinner } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { fmtDateTime } from '../lib/format';

interface AuditItem {
  id: number;
  /** null mientras el registro no se sella en la cadena de hashes (segundos). */
  seq: number | null;
  occurredAt: string;
  userId: string | null;
  userEmail: string | null;
  action: string;
  entityType: string | null;
  entityId: string | null;
  ip: string | null;
  userAgent: string | null;
  metadata: Record<string, unknown>;
}

type AuditPageData = { nextCursor: string | null; items: AuditItem[] };

const ACTION_GROUPS = [
  { value: '', label: 'Todas las acciones' },
  { value: 'auth.', label: 'Autenticación' },
  { value: 'lead.rut_revealed', label: 'Lectura de RUT' },
  { value: 'lead.', label: 'Leads' },
  { value: 'consent.', label: 'Consentimientos' },
  { value: 'message.', label: 'Mensajes' },
  { value: 'dentalink.', label: 'Dentalink' },
  { value: 'user.', label: 'Usuarios' },
  { value: 'privacy.', label: 'Privacidad' },
  { value: 'access.denied', label: 'Accesos denegados' },
];

const PAGE = 50;

export function AuditPage() {
  const [action, setAction] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  // Paginación por cursor: funciona igual con millones de registros (sin COUNT ni OFFSET).
  const list = useInfiniteQuery({
    queryKey: ['audit', action, from, to],
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: AuditPageData) => last.nextCursor ?? undefined,
    queryFn: ({ pageParam }): Promise<AuditPageData> =>
      api<{ nextCursor: string | null; items: AuditItem[] }>('/audit', {
        // Hora local del navegador (Chile cambia entre UTC-3 y UTC-4 según horario de verano).
        query: {
          action,
          from: from ? new Date(`${from}T00:00:00`).toISOString() : undefined,
          to: to ? new Date(`${to}T23:59:59.999`).toISOString() : undefined,
          limit: PAGE,
          cursor: pageParam,
        },
      }),
  });
  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  const isLoading = list.isLoading;
  const verify = useMutation({ mutationFn: () => api<{ ok: boolean; checked: number; brokenAtSeq: number | null; pending: number }>('/audit/verify') });

  return (
    <div className="mx-auto max-w-7xl p-4 sm:p-6">
      <PageHeader
        title="Registro de auditoría"
        description="Quién accedió o modificó datos personales: usuario, acción, fecha e IP. Registro de solo inserción con cadena de hashes."
        actions={
          <Button variant="secondary" icon={<ShieldCheck className="size-4" />} loading={verify.isPending} onClick={() => verify.mutate()}>
            Verificar integridad
          </Button>
        }
      />
      {verify.data && (
        <div className="mb-4">
          {verify.data.ok ? (
            <Alert tone="success" icon={<ShieldCheck className="size-4" />}>
              Integridad verificada: {verify.data.checked.toLocaleString('es-CL')} registros sellados sin alteraciones.
            </Alert>
          ) : (
            <Alert tone="error" icon={<ShieldX className="size-4" />}>
              ¡Alerta! La cadena de auditoría está rota en el registro #{verify.data.brokenAtSeq}. Posible manipulación: activa el plan de respuesta a incidentes.
            </Alert>
          )}
        </div>
      )}
      {verify.error && <Alert tone="error">{errorMessage(verify.error)}</Alert>}
      <div className="mb-3 flex flex-wrap gap-2">
        <select className="input w-auto" value={action} onChange={(e) => setAction(e.target.value)} aria-label="Tipo de acción">
          {ACTION_GROUPS.map((g) => (
            <option key={g.value} value={g.value}>
              {g.label}
            </option>
          ))}
        </select>
        <input type="date" className="input w-auto" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="Desde" />
        <input type="date" className="input w-auto" value={to} onChange={(e) => setTo(e.target.value)} aria-label="Hasta" />
      </div>
      <div className="card overflow-x-auto">
        {isLoading ? (
          <Spinner className="py-12" />
        ) : !items.length ? (
          <EmptyState icon={<ScrollText className="size-5" />} title="Sin registros para estos filtros" />
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-stone-50 text-left text-xs text-stone-500">
              <tr>
                <th className="px-3 py-2.5 font-medium">#</th>
                <th className="px-3 py-2.5 font-medium">Fecha</th>
                <th className="px-3 py-2.5 font-medium">Usuario</th>
                <th className="px-3 py-2.5 font-medium">Acción</th>
                <th className="px-3 py-2.5 font-medium">Entidad</th>
                <th className="px-3 py-2.5 font-medium">IP</th>
                <th className="px-3 py-2.5 font-medium">Detalle</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-stone-100 font-mono text-xs">
              {items.map((a) => (
                <tr key={a.id} className={a.action === 'access.denied' || a.action.includes('failed') || a.action.includes('locked') ? 'bg-red-50/50' : a.action === 'lead.rut_revealed' ? 'bg-amber-50/60' : ''}>
                  <td className="px-3 py-2 text-stone-400" title={a.seq ? `Sello #${a.seq}` : 'Pendiente de sellar en la cadena'}>
                    {a.id}
                    {a.seq === null && <span className="ml-1 text-amber-600">•</span>}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap text-stone-700">{fmtDateTime(a.occurredAt)}</td>
                  <td className="px-3 py-2 font-sans text-stone-800">{a.userEmail ?? <span className="text-stone-400">sistema / público</span>}</td>
                  <td className="px-3 py-2 text-brand-800">{a.action}</td>
                  <td className="px-3 py-2">
                    {a.entityType === 'lead' && a.entityId ? (
                      <Link to={`/leads/${a.entityId}`} className="text-brand-700 hover:underline">
                        lead:{a.entityId.slice(0, 8)}
                      </Link>
                    ) : a.entityType ? (
                      `${a.entityType}:${a.entityId?.slice(0, 8) ?? ''}`
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className="px-3 py-2 text-stone-600">{a.ip ?? '—'}</td>
                  <td className="max-w-xs truncate px-3 py-2 text-stone-500" title={JSON.stringify(a.metadata)}>
                    {Object.keys(a.metadata).length ? JSON.stringify(a.metadata) : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {list.hasNextPage && (
        <div className="mt-3 text-center">
          <Button variant="secondary" size="sm" loading={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
            Cargar más registros
          </Button>
        </div>
      )}
    </div>
  );
}
