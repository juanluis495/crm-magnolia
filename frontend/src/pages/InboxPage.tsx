import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  Check,
  CheckCheck,
  CircleAlert,
  ExternalLink,
  FlaskConical,
  Inbox,
  MessageCircleWarning,
  PanelRight,
  Search,
  SendHorizontal,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useAuth } from '../auth/AuthContext';
import { Avatar, ChannelBadge, ChannelIcon, StatusBadge } from '../components/badges';
import { DateRangeFilter, EMPTY_RANGE, type DayRange } from '../components/DateRangeFilter';
import { ConsentLinkButton, FollowupButton, invalidateLead, StatusSelect } from '../components/leadActions';
import { MediaAttachment } from '../components/MediaAttachment';
import { useToast } from '../components/toast';
import { Alert, Button, cx, EmptyState, Spinner } from '../components/ui';
import { api, ApiError, errorMessage } from '../lib/api';
import { CHANNEL_LABEL, chileDay, fmtDate, fmtDateTime, fmtTime, INQUIRY_LABEL, timeAgo, todayChile, addDays } from '../lib/format';
import { useLead, useQuickReplies } from '../lib/queries';
import type { Channel, ConversationSummary, Message } from '../lib/types';

type MessagePage = { items: Message[]; olderCursor: string | null };

const CHANNEL_FILTERS: Array<{ value: Channel | ''; label: string }> = [
  { value: '', label: 'Todos' },
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'instagram', label: 'Instagram' },
  { value: 'facebook', label: 'Facebook' },
  { value: 'web', label: 'Web' },
];

function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/** Convierte URLs en enlaces seguros sin usar HTML crudo (React escapa todo lo demás). */
function Linkified({ text }: { text: string }) {
  const parts = text.split(/(https?:\/\/[^\s]+)/g);
  return (
    <>
      {parts.map((p, i) =>
        /^https?:\/\//.test(p) ? (
          <a key={i} href={p} target="_blank" rel="noopener noreferrer nofollow" className="break-all underline">
            {p}
          </a>
        ) : (
          <Fragment key={i}>{p}</Fragment>
        ),
      )}
    </>
  );
}

function ConversationList({ selectedId, onSelect }: { selectedId: string | null; onSelect: (c: ConversationSummary) => void }) {
  const [channel, setChannel] = useState<Channel | ''>('');
  const [q, setQ] = useState('');
  const [unread, setUnread] = useState(false);
  const [range, setRange] = useState<DayRange>(EMPTY_RANGE);
  const dq = useDebounced(q);
  const filtered = Boolean(channel || dq || unread || range.from || range.to);
  // Paginación por cursor: cada página cuesta lo mismo aunque haya miles de conversaciones.
  const list = useInfiniteQuery({
    queryKey: ['conversations', { channel, q: dq, unread, from: range.from, to: range.to }],
    queryFn: ({ pageParam }) =>
      api<{ items: ConversationSummary[]; nextCursor: string | null }>('/conversations', {
        query: { channel, q: dq, unread: unread || undefined, from: range.from, to: range.to, cursor: pageParam },
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchInterval: 60_000,
  });
  const data = list.data?.pages.flatMap((p) => p.items);
  const isLoading = list.isLoading;

  return (
    <div className="flex h-full flex-col">
      <div className="space-y-2 border-b border-stone-200 p-3">
        <div className="relative">
          <Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-stone-400" />
          <input className="input pl-8" placeholder="Buscar por nombre, teléfono o correo" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Buscar conversaciones" />
        </div>
        <DateRangeFilter compact value={range} onChange={setRange} what="fecha del último mensaje" />
        <div className="flex flex-wrap items-center gap-1">
          {CHANNEL_FILTERS.map((f) => (
            <button
              key={f.value}
              type="button"
              onClick={() => setChannel(f.value)}
              className={cx(
                'rounded-full px-2.5 py-1 text-xs font-medium transition-colors',
                channel === f.value ? 'bg-brand-700 text-white' : 'bg-stone-100 text-stone-600 hover:bg-stone-200',
              )}
            >
              {f.label}
            </button>
          ))}
          <label className="ml-auto flex items-center gap-1 text-xs text-stone-600">
            <input type="checkbox" checked={unread} onChange={(e) => setUnread(e.target.checked)} className="accent-brand-700" />
            No leídos
          </label>
        </div>
      </div>
      <ul className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        {isLoading && <Spinner className="py-10" />}
        {data && !data.length && (
          <EmptyState icon={<Inbox className="size-5" />} title="Sin conversaciones">
            {filtered ? 'Ninguna conversación coincide con los filtros. Prueba con otras fechas o quita un filtro.' : 'Cuando llegue un mensaje por cualquier canal aparecerá aquí.'}
          </EmptyState>
        )}
        {data?.map((c) => (
          <li key={c.id}>
            <button
              type="button"
              onClick={() => onSelect(c)}
              className={cx(
                'flex w-full gap-3 border-b border-stone-100 px-3 py-3 text-left transition-colors',
                selectedId === c.id ? 'bg-brand-50' : 'hover:bg-stone-50',
              )}
            >
              <Avatar name={c.lead.fullName} channel={c.channel} />
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline justify-between gap-2">
                  <p className={cx('truncate text-sm', c.unreadCount ? 'font-semibold text-stone-900' : 'font-medium text-stone-800')}>{c.lead.fullName ?? c.lead.phone ?? 'Sin nombre'}</p>
                  <span className="shrink-0 text-[11px] text-stone-400">{timeAgo(c.lastMessageAt)}</span>
                </div>
                <div className="mt-0.5 flex items-center gap-2">
                  <p className={cx('min-w-0 flex-1 truncate text-xs', c.unreadCount ? 'text-stone-700' : 'text-stone-500')}>{c.lastMessagePreview}</p>
                  {c.unreadCount > 0 && <span className="rounded-full bg-brand-600 px-1.5 text-[11px] font-semibold text-white">{c.unreadCount}</span>}
                </div>
                <div className="mt-1 flex items-center gap-1.5">
                  <StatusBadge status={c.lead.status} />
                  {c.identityKind === 'form' && <span className="rounded bg-stone-100 px-1.5 py-0.5 text-[10px] text-stone-500">Formulario</span>}
                  {c.lead.campaign && <span className="truncate text-[11px] text-stone-400">{c.lead.campaign}</span>}
                </div>
              </div>
            </button>
          </li>
        ))}
        {list.hasNextPage && (
          <li className="p-3 text-center">
            <Button variant="ghost" size="sm" loading={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
              Cargar más conversaciones
            </Button>
          </li>
        )}
      </ul>
    </div>
  );
}

function MessageStatus({ m }: { m: Message }) {
  switch (m.status) {
    case 'simulated':
      return (
        <span title="Modo sandbox: no se envió a Meta" className="inline-flex items-center gap-0.5">
          <FlaskConical className="size-3" /> simulado
        </span>
      );
    case 'sent':
      return <Check className="size-3.5" aria-label="Enviado" />;
    case 'delivered':
      return <CheckCheck className="size-3.5" aria-label="Entregado" />;
    case 'read':
      return <CheckCheck className="size-3.5 text-sky-300" aria-label="Leído" />;
    case 'failed':
      return <CircleAlert className="size-3.5 text-red-200" aria-label="Falló" />;
    default:
      return null;
  }
}

function dayLabel(iso: string): string {
  const d = chileDay(iso);
  const today = todayChile();
  if (d === today) return 'Hoy';
  if (d === addDays(today, -1)) return 'Ayer';
  return fmtDate(iso);
}

function MessageBubble({ m }: { m: Message }) {
  if (m.direction === 'system') {
    return (
      <div className="mx-auto my-2 flex max-w-md items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
        <ShieldAlert className="mt-0.5 size-4 shrink-0" />
        <p>{m.body}</p>
      </div>
    );
  }
  const out = m.direction === 'out';
  return (
    <div className={cx('flex', out ? 'justify-end' : 'justify-start')}>
      <div
        className={cx(
          'max-w-[80%] rounded-2xl px-3.5 py-2 text-sm shadow-xs',
          out ? (m.status === 'failed' ? 'rounded-br-md bg-red-700 text-white' : 'rounded-br-md bg-brand-700 text-white') : 'rounded-bl-md border border-stone-200 bg-white text-stone-900',
        )}
      >
        {m.media && <MediaAttachment media={m.media} inverted={out} />}
        {/* Con el adjunto visible, se omite la etiqueta "[Imagen]" y se deja solo el texto/leyenda. */}
        {(() => {
          const text = m.media?.status === 'stored' ? m.body.replace(/^\[[^\]]+\]\s*/, '') : m.body;
          return text ? (
            <p className="break-words whitespace-pre-wrap">
              <Linkified text={text} />
            </p>
          ) : null;
        })()}
        {m.redacted && (
          <p className={cx('mt-1 flex items-center gap-1 text-[11px]', out ? 'text-brand-100' : 'text-amber-700')}>
            <ShieldCheck className="size-3" /> Dato sensible oculto
          </p>
        )}
        <div className={cx('mt-1 flex items-center justify-end gap-1.5 text-[11px]', out ? 'text-brand-100' : 'text-stone-400')}>
          {out && m.sentByName && <span className="truncate">{m.sentByName}</span>}
          <span>{fmtTime(m.createdAt)}</span>
          {out && <MessageStatus m={m} />}
        </div>
        {m.status === 'failed' && m.error && <p className="mt-1 text-[11px] text-red-100">{m.error}</p>}
      </div>
    </div>
  );
}

function Composer({ conversation, onSent }: { conversation: ConversationSummary; onSent: (m: Message) => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const { data: quickReplies } = useQuickReplies(can('quick_replies:use'));
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const [blocked, setBlocked] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);

  const token = text.startsWith('/') && !text.includes(' ') ? text.toLowerCase() : null;
  const matches = useMemo(() => (token ? (quickReplies ?? []).filter((q) => q.shortcut.startsWith(token) || q.title.toLowerCase().includes(token.slice(1))).slice(0, 6) : []), [token, quickReplies]);
  useEffect(() => setActive(0), [token]);

  const send = useMutation({
    mutationFn: (body: string) => api<{ message: Message }>(`/conversations/${conversation.id}/messages`, { body: { body } }).then((r) => r.message),
    onSuccess: (m) => {
      setText('');
      setBlocked(null);
      onSent(m);
      if (m.status === 'failed') toast({ tone: 'error', title: 'El mensaje no se pudo entregar', body: m.error ?? undefined });
    },
    onError: (e) => {
      if (e instanceof ApiError && e.status === 422) setBlocked(e.message);
      else toast({ tone: 'error', title: 'Error al enviar', body: errorMessage(e) });
    },
  });

  function insert(body: string) {
    setText(body);
    requestAnimationFrame(() => ref.current?.focus());
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (matches.length) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActive((a) => (a + 1) % matches.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActive((a) => (a - 1 + matches.length) % matches.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        insert(matches[active]!.body);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (text.trim()) send.mutate(text);
    }
  }

  if (!can('inbox:reply')) return null;
  if (conversation.identityKind === 'form') {
    return (
      <div className="border-t border-stone-200 bg-white p-3">
        <Alert tone="info" icon={<MessageCircleWarning className="size-4" />}>
          Este lead llegó por un formulario ({CHANNEL_LABEL[conversation.channel]}) y no tiene un chat abierto. Contáctalo por WhatsApp desde el panel del lead o por teléfono.
        </Alert>
      </div>
    );
  }

  const windowClosed = conversation.channel === 'whatsapp' && conversation.lastInboundAt && Date.now() - new Date(conversation.lastInboundAt).getTime() > 24 * 3600_000;

  return (
    <div className="relative border-t border-stone-200 bg-white p-3">
      {matches.length > 0 && (
        <ul className="absolute right-3 bottom-full left-3 mb-1 overflow-hidden rounded-xl border border-stone-200 bg-white shadow-lg" role="listbox" aria-label="Respuestas rápidas">
          {matches.map((q, i) => (
            <li key={q.id} role="option" aria-selected={i === active}>
              <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => insert(q.body)} className={cx('block w-full px-3 py-2 text-left', i === active ? 'bg-brand-50' : 'hover:bg-stone-50')}>
                <p className="text-sm">
                  <span className="font-mono font-semibold text-brand-700">{q.shortcut}</span> <span className="text-stone-700">{q.title}</span>
                </p>
                <p className="truncate text-xs text-stone-500">{q.body}</p>
              </button>
            </li>
          ))}
        </ul>
      )}
      {blocked && (
        <div className="mb-2">
          <Alert tone="warning" icon={<ShieldAlert className="size-4" />}>
            {blocked}
          </Alert>
        </div>
      )}
      {windowClosed && (
        <p className="mb-2 text-xs text-amber-700">Han pasado más de 24 h desde el último mensaje del paciente: WhatsApp solo permite plantillas aprobadas.</p>
      )}
      {conversation.lead.doNotContact ? (
        <Alert tone="warning">El paciente pidió no ser contactado.</Alert>
      ) : (
        <div className="flex items-end gap-2">
          <textarea
            ref={ref}
            rows={2}
            className="input min-h-[44px] resize-none"
            placeholder='Escribe una respuesta… (usa "/" para respuestas rápidas, Shift+Enter para nueva línea)'
            value={text}
            maxLength={4000}
            onChange={(e) => {
              setText(e.target.value);
              setBlocked(null);
            }}
            onKeyDown={onKeyDown}
            aria-label="Mensaje"
          />
          <Button onClick={() => text.trim() && send.mutate(text)} loading={send.isPending} disabled={!text.trim()} icon={<SendHorizontal className="size-4" />} aria-label="Enviar">
            <span className="hidden sm:inline">Enviar</span>
          </Button>
        </div>
      )}
      <p className="mt-1.5 flex items-center gap-1 text-[11px] text-stone-400">
        <ShieldCheck className="size-3" /> Nunca pidas el RUT por este canal: usa «Enviar formulario seguro».
      </p>
    </div>
  );
}

function Thread({ conversation, onBack, onTogglePanel }: { conversation: ConversationSummary; onBack: () => void; onTogglePanel: () => void }) {
  const qc = useQueryClient();
  const bottom = useRef<HTMLDivElement>(null);
  const { data: page, isLoading } = useQuery({
    queryKey: ['messages', conversation.id],
    queryFn: () => api<MessagePage>(`/conversations/${conversation.id}/messages`),
  });
  // Mensajes más antiguos cargados a pedido (cursor), sin recargar los recientes.
  const [older, setOlder] = useState<{ items: Message[]; cursor: string | null; loaded: boolean }>({ items: [], cursor: null, loaded: false });
  const [loadingOlder, setLoadingOlder] = useState(false);
  useEffect(() => setOlder({ items: [], cursor: null, loaded: false }), [conversation.id]);
  const olderCursor = older.loaded ? older.cursor : (page?.olderCursor ?? null);
  const messages = [...older.items, ...(page?.items ?? [])];

  async function loadOlder() {
    if (!olderCursor) return;
    setLoadingOlder(true);
    try {
      const r = await api<MessagePage>(`/conversations/${conversation.id}/messages`, { query: { cursor: olderCursor } });
      setOlder((o) => ({ items: [...r.items, ...o.items], cursor: r.olderCursor, loaded: true }));
    } finally {
      setLoadingOlder(false);
    }
  }

  useEffect(() => {
    if (conversation.unreadCount > 0) {
      void api(`/conversations/${conversation.id}/read`, { method: 'POST' }).then(() => qc.invalidateQueries({ queryKey: ['conversations'] }));
    }
  }, [conversation.id, conversation.unreadCount, qc]);

  const newest = page?.items[page.items.length - 1]?.id;
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' });
  }, [newest, conversation.id]);

  const onSent = (m: Message) => {
    qc.setQueryData<MessagePage>(['messages', conversation.id], (old) =>
      old && !old.items.some((x) => x.id === m.id) ? { ...old, items: [...old.items, m] } : old,
    );
    invalidateLead(qc, conversation.leadId);
  };

  let lastDay = '';
  const items: ReactNode[] = [];
  for (const m of messages) {
    const d = chileDay(m.createdAt);
    if (d !== lastDay) {
      lastDay = d;
      items.push(
        <div key={`d-${d}`} className="my-3 text-center">
          <span className="rounded-full bg-stone-200/70 px-2.5 py-0.5 text-[11px] font-medium text-stone-600">{dayLabel(m.createdAt)}</span>
        </div>,
      );
    }
    items.push(<MessageBubble key={m.id} m={m} />);
  }

  return (
    <div className="flex h-full min-w-0 flex-col">
      <div className="flex items-center gap-3 border-b border-stone-200 bg-white px-3 py-2.5">
        <button type="button" onClick={onBack} className="rounded-lg p-1.5 text-stone-600 hover:bg-stone-100 md:hidden" aria-label="Volver">
          <ArrowLeft className="size-5" />
        </button>
        <Avatar name={conversation.lead.fullName} channel={conversation.channel} size="sm" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-stone-900">{conversation.lead.fullName ?? conversation.lead.phone ?? 'Sin nombre'}</p>
          <p className="flex items-center gap-1 text-xs text-stone-500">
            <ChannelIcon channel={conversation.channel} className="size-3" /> {CHANNEL_LABEL[conversation.channel]}
            {conversation.lead.campaign && <> · {conversation.lead.campaign}</>}
          </p>
        </div>
        <Link to={`/leads/${conversation.leadId}`} className="hidden items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium text-brand-700 hover:bg-brand-50 sm:flex">
          Ficha <ExternalLink className="size-3.5" />
        </Link>
        <button type="button" onClick={onTogglePanel} className="rounded-lg p-1.5 text-stone-600 hover:bg-stone-100 xl:hidden" aria-label="Ver datos del lead">
          <PanelRight className="size-5" />
        </button>
      </div>
      <div className="scroll-thin min-h-0 flex-1 space-y-2 overflow-y-auto bg-stone-100/60 px-3 py-3 sm:px-6">
        {olderCursor && (
          <div className="text-center">
            <Button variant="ghost" size="sm" loading={loadingOlder} onClick={() => void loadOlder()}>
              Cargar mensajes anteriores
            </Button>
          </div>
        )}
        {isLoading ? <Spinner className="py-10" /> : items}
        <div ref={bottom} />
      </div>
      <Composer conversation={conversation} onSent={onSent} />
    </div>
  );
}

function LeadPanel({ leadId }: { leadId: string }) {
  const { can } = useAuth();
  const { data: lead, isLoading } = useLead(leadId);
  const qc = useQueryClient();
  const toast = useToast();
  const startWa = useMutation({
    mutationFn: () => api<{ conversationId: string }>(`/leads/${leadId}/whatsapp/start`, { method: 'POST' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['conversations'] });
      toast({ tone: 'success', title: 'Plantilla de WhatsApp enviada' });
    },
    onError: (e) => toast({ tone: 'error', title: 'No se pudo iniciar WhatsApp', body: errorMessage(e) }),
  });
  if (isLoading || !lead) return <Spinner className="py-10" />;
  const canWrite = can('leads:write');
  return (
    <div className="space-y-4 p-4">
      <div className="flex flex-col items-center text-center">
        <Avatar name={lead.fullName} size="lg" />
        <p className="mt-2 font-semibold text-stone-900">{lead.fullName ?? 'Sin nombre'}</p>
        <div className="mt-1 flex flex-wrap justify-center gap-1">
          <ChannelBadge channel={lead.channel} />
          <StatusBadge status={lead.status} />
        </div>
      </div>
      <dl className="space-y-2 text-sm">
        {[
          ['Teléfono', lead.phone],
          ['Correo', lead.email],
          ['Campaña', lead.campaign ?? 'Directo'],
          ['Motivo', lead.inquiryReason ? INQUIRY_LABEL[lead.inquiryReason] : null],
          ['Responsable', lead.assignedToName],
          ['Primer contacto', fmtDateTime(lead.firstInboundAt)],
        ].map(([k, v]) => (
          <div key={k} className="flex justify-between gap-2">
            <dt className="text-stone-500">{k}</dt>
            <dd className="truncate text-right text-stone-900">{v ?? '—'}</dd>
          </div>
        ))}
      </dl>
      {canWrite && (
        <div>
          <p className="label">Estado</p>
          <StatusSelect lead={lead} />
        </div>
      )}
      <div className="rounded-lg border border-stone-200 p-3 text-sm">
        <p className="mb-1 flex items-center gap-1.5 font-medium text-stone-800">
          <ShieldCheck className="size-4 text-brand-700" /> Consentimiento y RUT
        </p>
        {lead.consentAt ? (
          <p className="text-emerald-700">
            Aceptado (v{lead.consentVersion}) · RUT {lead.rutHint}
          </p>
        ) : (
          <p className="text-stone-500">Pendiente. El RUT solo se solicita en el formulario seguro.</p>
        )}
        {can('consent:send') && (
          <div className="mt-2">
            <ConsentLinkButton lead={lead} size="sm" />
          </div>
        )}
      </div>
      <div className="flex flex-col gap-2">
        {can('followups:manage') && <FollowupButton leadId={lead.id} size="sm" />}
        {lead.phone && can('inbox:reply') && (
          <Button variant="secondary" size="sm" onClick={() => startWa.mutate()} loading={startWa.isPending}>
            Iniciar WhatsApp (plantilla)
          </Button>
        )}
        <Link to={`/leads/${lead.id}`} className="text-center text-sm font-medium text-brand-700 hover:underline">
          Ver ficha completa →
        </Link>
      </div>
    </div>
  );
}

export function InboxPage() {
  const [params, setParams] = useSearchParams();
  const selectedId = params.get('c');
  const [panelOpen, setPanelOpen] = useState(false);
  const qc = useQueryClient();

  // Misma raíz ['conversations'] para que los eventos en tiempo real también refresquen la conversación abierta.
  const { data: selected } = useQuery({
    queryKey: ['conversations', 'detail', selectedId],
    queryFn: () => api<{ conversation: ConversationSummary }>(`/conversations/${selectedId}`).then((r) => r.conversation),
    enabled: Boolean(selectedId),
    initialData: () => {
      for (const [, list] of qc.getQueriesData<unknown>({ queryKey: ['conversations'] })) {
        const hit = Array.isArray(list) ? (list as ConversationSummary[]).find((c) => c.id === selectedId) : undefined;
        if (hit) return hit;
      }
      return undefined;
    },
  });

  return (
    <div className="flex h-full">
      <div className={cx('w-full shrink-0 border-r border-stone-200 bg-white md:w-80 lg:w-96', selectedId && 'hidden md:block')}>
        <ConversationList selectedId={selectedId} onSelect={(c) => setParams({ c: c.id })} />
      </div>
      <div className={cx('min-w-0 flex-1', !selectedId && 'hidden md:block')}>
        {selected ? (
          <Thread conversation={selected} onBack={() => setParams({})} onTogglePanel={() => setPanelOpen((v) => !v)} />
        ) : (
          <div className="flex h-full items-center justify-center">
            <EmptyState icon={<Inbox className="size-5" />} title="Selecciona una conversación">
              WhatsApp, Instagram, Facebook y el formulario web llegan a esta misma bandeja.
            </EmptyState>
          </div>
        )}
      </div>
      {selected && (
        <aside
          className={cx(
            'scroll-thin w-80 shrink-0 overflow-y-auto border-l border-stone-200 bg-white',
            panelOpen ? 'fixed inset-y-0 right-0 z-30 shadow-xl xl:static xl:shadow-none' : 'hidden xl:block',
          )}
        >
          <div className="flex justify-end p-2 xl:hidden">
            <Button variant="ghost" size="sm" onClick={() => setPanelOpen(false)}>
              Cerrar
            </Button>
          </div>
          <LeadPanel leadId={selected.leadId} />
        </aside>
      )}
    </div>
  );
}
