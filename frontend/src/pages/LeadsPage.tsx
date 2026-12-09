import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarCheck, Plus, Search, ShieldCheck, Stethoscope, UserRound } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useAuth } from '../auth/AuthContext';
import { ChannelBadge, STATUS_DOT, StatusBadge } from '../components/badges';
import { DateRangeFilter, EMPTY_RANGE, type DayRange } from '../components/DateRangeFilter';
import { LostReasonModal } from '../components/leadActions';
import { useToast } from '../components/toast';
import { Alert, Button, cx, EmptyState, Field, Modal, PageHeader, Spinner } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { CHANNEL_LABEL, fmtDateTime, INQUIRY_LABEL, LOST_REASON_LABEL, STATUS_LABEL, STATUS_ORDER, timeAgo } from '../lib/format';
import type { Channel, InquiryReason, Lead, LeadStatus, LostReason } from '../lib/types';

type Board = { columns: Record<LeadStatus, Lead[]>; counts: Partial<Record<LeadStatus, number>> };

function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

function LeadCard({ lead, overlay = false }: { lead: Lead; overlay?: boolean }) {
  return (
    <div className={cx('rounded-lg border border-stone-200 bg-white p-3 shadow-xs', overlay && 'rotate-1 shadow-lg ring-2 ring-brand-300')}>
      <div className="flex items-start justify-between gap-2">
        <p className="truncate text-sm font-medium text-stone-900">{lead.fullName ?? lead.phone ?? 'Sin nombre'}</p>
        <ChannelBadge channel={lead.channel} compact />
      </div>
      {lead.campaign && <p className="mt-0.5 truncate text-xs text-brand-700">{lead.campaign}</p>}
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-stone-500">
        <span title={fmtDateTime(lead.statusChangedAt)}>{timeAgo(lead.statusChangedAt)}</span>
        {lead.inquiryReason && <span>{INQUIRY_LABEL[lead.inquiryReason]}</span>}
        {lead.consentAt && (
          <span className="inline-flex items-center gap-0.5 text-emerald-700">
            <ShieldCheck className="size-3" /> Consentimiento
          </span>
        )}
        {lead.assignedToName && (
          <span className="inline-flex items-center gap-0.5">
            <UserRound className="size-3" /> {lead.assignedToName.split(' ')[0]}
          </span>
        )}
      </div>
      {lead.status === 'perdido' && lead.lostReason && <p className="mt-1.5 text-[11px] text-stone-500">Motivo: {LOST_REASON_LABEL[lead.lostReason]}</p>}
      {lead.status === 'cita_agendada' && lead.appointmentAt && (
        <p className="mt-1.5 flex items-center gap-1 text-[11px] text-emerald-700">
          <CalendarCheck className="size-3" /> {fmtDateTime(lead.appointmentAt)}
        </p>
      )}
    </div>
  );
}

function DraggableCard({ lead }: { lead: Lead }) {
  const navigate = useNavigate();
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: lead.id, data: { lead } });
  return (
    <div
      ref={setNodeRef}
      {...listeners}
      {...attributes}
      onClick={() => navigate(`/leads/${lead.id}`)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') navigate(`/leads/${lead.id}`);
        listeners?.onKeyDown?.(e);
      }}
      className={cx('cursor-grab touch-none active:cursor-grabbing', isDragging && 'opacity-40')}
      aria-label={`${lead.fullName ?? 'Lead'}: arrastra para cambiar de estado o presiona Enter para abrir`}
    >
      <LeadCard lead={lead} />
    </div>
  );
}

function Column({ status, leads, count }: { status: LeadStatus; leads: Lead[]; count: number }) {
  const { setNodeRef, isOver } = useDroppable({ id: status });
  return (
    <div className="flex min-w-[260px] flex-1 flex-col rounded-xl bg-stone-100/80">
      <div className="flex items-center gap-2 px-3 py-2.5">
        <span className={cx('size-2 rounded-full', STATUS_DOT[status])} />
        <h2 className="text-sm font-semibold text-stone-800">{STATUS_LABEL[status]}</h2>
        <span className="ml-auto rounded-full bg-white px-2 text-xs font-medium text-stone-600">{count}</span>
      </div>
      <div ref={setNodeRef} className={cx('scroll-thin min-h-24 flex-1 space-y-2 overflow-y-auto rounded-b-xl p-2 transition-colors', isOver && 'bg-brand-100/60')}>
        {leads.map((l) => (
          <DraggableCard key={l.id} lead={l} />
        ))}
        {!leads.length && <p className="py-6 text-center text-xs text-stone-400">Arrastra leads aquí</p>}
      </div>
    </div>
  );
}

function NewLeadModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const [form, setForm] = useState({ fullName: '', phone: '', email: '', channel: 'whatsapp' as Channel, campaign: '', inquiryReason: '' as InquiryReason | '' });
  const [error, setError] = useState<string | null>(null);
  const m = useMutation({
    mutationFn: () =>
      api<{ lead: Lead }>('/leads', {
        body: {
          fullName: form.fullName,
          phone: form.phone || null,
          email: form.email || null,
          channel: form.channel,
          campaign: form.campaign || null,
          inquiryReason: form.inquiryReason || null,
        },
      }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ['board'] });
      toast({ tone: 'success', title: 'Lead creado' });
      onClose();
      navigate(`/leads/${r.lead.id}`);
    },
    onError: (e) => setError(errorMessage(e)),
  });
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Nuevo lead manual"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancelar
          </Button>
          <Button loading={m.isPending} disabled={form.fullName.trim().length < 2 || (!form.phone && !form.email)} onClick={() => m.mutate()}>
            Crear lead
          </Button>
        </>
      }
    >
      <div className="grid gap-3 sm:grid-cols-2">
        {error && (
          <div className="sm:col-span-2">
            <Alert tone="error">{error}</Alert>
          </div>
        )}
        <div className="sm:col-span-2">
          <Field label="Nombre completo">{(id) => <input id={id} className="input" value={form.fullName} onChange={set('fullName')} />}</Field>
        </div>
        <Field label="Teléfono">{(id) => <input id={id} className="input" placeholder="+56 9 1234 5678" value={form.phone} onChange={set('phone')} />}</Field>
        <Field label="Correo">{(id) => <input id={id} type="email" className="input" value={form.email} onChange={set('email')} />}</Field>
        <Field label="Canal de origen">
          {(id) => (
            <select id={id} className="input" value={form.channel} onChange={set('channel')}>
              {Object.entries(CHANNEL_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Motivo de consulta">
          {(id) => (
            <select id={id} className="input" value={form.inquiryReason} onChange={set('inquiryReason')}>
              <option value="">Sin especificar</option>
              {Object.entries(INQUIRY_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          )}
        </Field>
        <div className="sm:col-span-2">
          <Field label="Campaña (opcional)">{(id) => <input id={id} className="input" value={form.campaign} onChange={set('campaign')} />}</Field>
        </div>
        <p className="text-xs text-stone-500 sm:col-span-2">No ingreses RUT ni información clínica aquí: el RUT se registra solo mediante el formulario seguro o de forma presencial.</p>
      </div>
    </Modal>
  );
}

function BoardView() {
  const { can } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const [channel, setChannel] = useState<Channel | ''>('');
  const [q, setQ] = useState('');
  const dq = useDebounced(q);
  const [dragging, setDragging] = useState<Lead | null>(null);
  const [pendingLost, setPendingLost] = useState<Lead | null>(null);
  const [newOpen, setNewOpen] = useState(false);
  const [range, setRange] = useState<DayRange>(EMPTY_RANGE);
  const key = ['board', { channel, q: dq, from: range.from, to: range.to }];

  const { data, isLoading } = useQuery({
    queryKey: key,
    queryFn: () => api<Board>('/leads/board', { query: { channel, q: dq, from: range.from, to: range.to } }),
  });

  const move = useMutation({
    mutationFn: (v: { lead: Lead; status: LeadStatus; lostReason?: LostReason; note?: string }) =>
      api(`/leads/${v.lead.id}/status`, { body: { status: v.status, lostReason: v.lostReason, note: v.note || undefined } }),
    onMutate: async (v) => {
      await qc.cancelQueries({ queryKey: key });
      const prev = qc.getQueryData<Board>(key);
      if (prev) {
        const columns = Object.fromEntries(STATUS_ORDER.map((s) => [s, prev.columns[s].filter((l) => l.id !== v.lead.id)])) as Board['columns'];
        columns[v.status] = [{ ...v.lead, status: v.status, statusChangedAt: new Date().toISOString() }, ...columns[v.status]];
        const counts = { ...prev.counts };
        counts[v.lead.status] = (counts[v.lead.status] ?? 1) - 1;
        counts[v.status] = (counts[v.status] ?? 0) + 1;
        qc.setQueryData<Board>(key, { columns, counts });
      }
      return { prev };
    },
    onError: (e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(key, ctx.prev);
      toast({ tone: 'error', title: 'No se pudo mover el lead', body: errorMessage(e) });
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: ['board'] }),
  });

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }), useSensor(KeyboardSensor));

  function onDragStart(e: DragStartEvent) {
    setDragging((e.active.data.current?.lead as Lead) ?? null);
  }
  function onDragEnd(e: DragEndEvent) {
    setDragging(null);
    const lead = e.active.data.current?.lead as Lead | undefined;
    const to = e.over?.id as LeadStatus | undefined;
    if (!lead || !to || to === lead.status) return;
    if (!can('leads:write')) return;
    if (to === 'perdido') setPendingLost(lead);
    else move.mutate({ lead, status: to });
  }

  return (
    <div className="flex h-full flex-col p-4 sm:p-6">
      <PageHeader
        title="Leads"
        description="Arrastra las tarjetas para cambiar el estado. Cada cambio queda en el historial."
        actions={
          <>
            <div className="relative">
              <Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-stone-400" />
              <input className="input w-56 pl-8" placeholder="Buscar nombre, teléfono, RUT…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Buscar leads" />
            </div>
            <select className="input w-auto" value={channel} onChange={(e) => setChannel(e.target.value as Channel | '')} aria-label="Filtrar por canal">
              <option value="">Todos los canales</option>
              {Object.entries(CHANNEL_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
            <DateRangeFilter value={range} onChange={setRange} what="fecha de ingreso del lead" />
            {can('leads:create') && (
              <Button icon={<Plus className="size-4" />} onClick={() => setNewOpen(true)}>
                Nuevo lead
              </Button>
            )}
          </>
        }
      />
      {isLoading || !data ? (
        <Spinner className="py-16" />
      ) : (
        <DndContext sensors={sensors} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={() => setDragging(null)}>
          <div className="scroll-thin flex min-h-0 flex-1 gap-3 overflow-x-auto pb-2">
            {STATUS_ORDER.map((s) => (
              <Column key={s} status={s} leads={data.columns[s]} count={data.counts[s] ?? 0} />
            ))}
          </div>
          <DragOverlay>{dragging ? <LeadCard lead={dragging} overlay /> : null}</DragOverlay>
        </DndContext>
      )}
      <LostReasonModal
        open={Boolean(pendingLost)}
        busy={move.isPending}
        onClose={() => setPendingLost(null)}
        onConfirm={(reason, note) => {
          if (pendingLost) move.mutate({ lead: pendingLost, status: 'perdido', lostReason: reason, note });
          setPendingLost(null);
        }}
      />
      <NewLeadModal open={newOpen} onClose={() => setNewOpen(false)} />
    </div>
  );
}

/** Vista del odontólogo: solo pacientes derivados (cita agendada), solo lectura (HU08). */
function DerivedList() {
  const [q, setQ] = useState('');
  const dq = useDebounced(q);
  const { data, isLoading } = useQuery({
    queryKey: ['leads', 'derived', dq],
    queryFn: () => api<{ total: number; items: Lead[] }>('/leads', { query: { q: dq, limit: 100 } }),
  });
  return (
    <div className="p-4 sm:p-6">
      <PageHeader
        title="Pacientes derivados"
        description="Leads con cita agendada. Consulta su historial de contacto antes de la atención (solo lectura)."
        actions={
          <div className="relative">
            <Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-stone-400" />
            <input className="input w-64 pl-8" placeholder="Buscar paciente" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Buscar paciente" />
          </div>
        }
      />
      <div className="card overflow-hidden">
        {isLoading ? (
          <Spinner className="py-12" />
        ) : !data?.items.length ? (
          <EmptyState icon={<Stethoscope className="size-5" />} title="Sin pacientes derivados" />
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-stone-50 text-left text-xs text-stone-500">
              <tr>
                <th className="px-4 py-2.5 font-medium">Paciente</th>
                <th className="px-4 py-2.5 font-medium">Cita</th>
                <th className="hidden px-4 py-2.5 font-medium sm:table-cell">Motivo</th>
                <th className="hidden px-4 py-2.5 font-medium md:table-cell">Canal</th>
                <th className="px-4 py-2.5 font-medium">Estado</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-stone-100">
              {data.items.map((l) => (
                <tr key={l.id} className="hover:bg-stone-50">
                  <td className="px-4 py-2.5">
                    <Link to={`/leads/${l.id}`} className="font-medium text-brand-800 hover:underline">
                      {l.fullName ?? 'Sin nombre'}
                    </Link>
                  </td>
                  <td className="px-4 py-2.5 text-stone-700">{fmtDateTime(l.appointmentAt)}</td>
                  <td className="hidden px-4 py-2.5 text-stone-700 sm:table-cell">{l.inquiryReason ? INQUIRY_LABEL[l.inquiryReason] : '—'}</td>
                  <td className="hidden px-4 py-2.5 md:table-cell">
                    <ChannelBadge channel={l.channel} />
                  </td>
                  <td className="px-4 py-2.5">
                    <StatusBadge status={l.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

export function LeadsPage() {
  const { can } = useAuth();
  return can('leads:read') ? <BoardView /> : <DerivedList />;
}
