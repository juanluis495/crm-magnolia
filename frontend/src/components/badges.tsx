import { Globe } from 'lucide-react';
import { CHANNEL_LABEL, STATUS_LABEL } from '../lib/format';
import type { Channel, LeadStatus } from '../lib/types';
import { cx } from './ui';

/** Íconos de canal propios (lucide ya no incluye logos de marcas). */
function WhatsAppGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden>
      <path d="M12 2.2A9.7 9.7 0 0 0 3.7 16.9L2.3 21.8l5-1.3A9.8 9.8 0 1 0 12 2.2Zm0 17.8a8 8 0 0 1-4.1-1.1l-.3-.2-3 .8.8-2.9-.2-.3A8.1 8.1 0 1 1 12 20Zm4.4-6c-.2-.1-1.4-.7-1.6-.8-.2-.1-.4-.1-.6.1l-.7.9c-.1.2-.3.2-.5.1a6.6 6.6 0 0 1-3.3-2.9c-.2-.4.2-.4.7-1.3.1-.2 0-.3 0-.4l-.7-1.8c-.2-.5-.4-.4-.6-.4h-.5c-.2 0-.5.1-.7.3-.2.3-.9.9-.9 2.2s.9 2.5 1.1 2.7c.1.2 1.8 2.8 4.4 3.9 1.7.7 2.3.8 3.1.6.5-.1 1.4-.6 1.6-1.1.2-.6.2-1 .1-1.1l-.5-.3Z" />
    </svg>
  );
}

function InstagramGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
      <rect x="3" y="3" width="18" height="18" rx="5" />
      <circle cx="12" cy="12" r="4" />
      <circle cx="17.5" cy="6.5" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

function FacebookGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden>
      <path d="M13.5 21v-7.5h2.6l.4-3h-3V8.6c0-.9.3-1.5 1.5-1.5h1.6V4.4c-.3 0-1.2-.1-2.3-.1-2.3 0-3.9 1.4-3.9 4v2.2H7.8v3h2.6V21h3.1Z" />
    </svg>
  );
}

const CHANNEL_STYLE: Record<Channel, string> = {
  whatsapp: 'text-whatsapp bg-emerald-50 ring-emerald-200',
  instagram: 'text-instagram bg-fuchsia-50 ring-fuchsia-200',
  facebook: 'text-facebook bg-blue-50 ring-blue-200',
  web: 'text-slate-700 bg-slate-100 ring-slate-200',
};

export function ChannelIcon({ channel, className = 'size-4' }: { channel: Channel; className?: string }) {
  switch (channel) {
    case 'whatsapp':
      return <WhatsAppGlyph className={className} />;
    case 'instagram':
      return <InstagramGlyph className={className} />;
    case 'facebook':
      return <FacebookGlyph className={className} />;
    default:
      return <Globe className={className} aria-hidden />;
  }
}

export function ChannelBadge({ channel, compact = false }: { channel: Channel; compact?: boolean }) {
  return (
    <span
      title={CHANNEL_LABEL[channel]}
      className={cx('inline-flex items-center gap-1 rounded-full font-medium ring-1 ring-inset', CHANNEL_STYLE[channel], compact ? 'p-1' : 'px-2 py-0.5 text-xs')}
    >
      <ChannelIcon channel={channel} className={compact ? 'size-3.5' : 'size-3.5'} />
      {!compact && CHANNEL_LABEL[channel]}
      {compact && <span className="sr-only">{CHANNEL_LABEL[channel]}</span>}
    </span>
  );
}

const STATUS_STYLE: Record<LeadStatus, string> = {
  nuevo: 'bg-indigo-50 text-indigo-800 ring-indigo-200',
  contactado: 'bg-amber-50 text-amber-800 ring-amber-200',
  cita_agendada: 'bg-emerald-50 text-emerald-800 ring-emerald-200',
  perdido: 'bg-stone-100 text-stone-600 ring-stone-200',
};

export const STATUS_DOT: Record<LeadStatus, string> = {
  nuevo: 'bg-indigo-500',
  contactado: 'bg-amber-500',
  cita_agendada: 'bg-emerald-500',
  perdido: 'bg-stone-400',
};

export function StatusBadge({ status }: { status: LeadStatus }) {
  return (
    <span className={cx('inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset', STATUS_STYLE[status])}>
      <span className={cx('size-1.5 rounded-full', STATUS_DOT[status])} />
      {STATUS_LABEL[status]}
    </span>
  );
}

export function Avatar({ name, channel, size = 'md' }: { name: string | null; channel?: Channel; size?: 'sm' | 'md' | 'lg' }) {
  const initials = (name ?? '?')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join('') || '?';
  const sizes = { sm: 'size-8 text-xs', md: 'size-10 text-sm', lg: 'size-14 text-lg' };
  return (
    <div className="relative shrink-0">
      <div className={cx('flex items-center justify-center rounded-full bg-brand-100 font-semibold text-brand-800', sizes[size])}>{initials}</div>
      {channel && (
        <span className={cx('absolute -right-1 -bottom-1 rounded-full bg-white p-0.5 ring-1', CHANNEL_STYLE[channel])}>
          <ChannelIcon channel={channel} className="size-3" />
        </span>
      )}
    </div>
  );
}
