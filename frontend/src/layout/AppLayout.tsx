import { useQueryClient } from '@tanstack/react-query';
import {
  Bell,
  CalendarClock,
  ChartColumn,
  FlaskConical,
  Inbox,
  LogOut,
  Menu,
  MessageSquareText,
  ScrollText,
  ShieldCheck,
  SquareKanban,
  Stethoscope,
  UserCog,
  UserRound,
  Wallet,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState, type ComponentType } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { useAuth } from '../auth/AuthContext';
import { cx } from '../components/ui';
import { api } from '../lib/api';
import { timeAgo } from '../lib/format';
import { useNotifications } from '../lib/queries';
import type { Permission } from '../lib/types';
import { useRealtime } from '../realtime/useRealtime';

interface NavItem {
  to: string;
  label: string;
  icon: ComponentType<{ className?: string }>;
  perm?: Permission;
  show?: (can: (p: Permission) => boolean) => boolean;
}

const NAV: Array<{ section?: string; items: NavItem[] }> = [
  {
    items: [
      { to: '/bandeja', label: 'Bandeja', icon: Inbox, perm: 'inbox:read' },
      { to: '/leads', label: 'Leads', icon: SquareKanban, perm: 'leads:read' },
      { to: '/leads', label: 'Pacientes derivados', icon: Stethoscope, show: (can) => !can('leads:read') && can('leads:read_derived') },
      { to: '/seguimientos', label: 'Seguimientos', icon: CalendarClock, perm: 'followups:manage' },
      { to: '/dashboard', label: 'Métricas', icon: ChartColumn, perm: 'dashboard:read' },
      { to: '/inversion', label: 'Inversión publicitaria', icon: Wallet, perm: 'marketing:manage' },
    ],
  },
  {
    section: 'Administración',
    items: [
      { to: '/usuarios', label: 'Usuarios y roles', icon: UserCog, perm: 'users:manage' },
      { to: '/respuestas-rapidas', label: 'Respuestas rápidas', icon: MessageSquareText, perm: 'quick_replies:manage' },
      { to: '/privacidad', label: 'Privacidad', icon: ShieldCheck, perm: 'privacy:manage' },
      { to: '/auditoria', label: 'Auditoría', icon: ScrollText, perm: 'audit:read' },
    ],
  },
];

function NotificationsMenu() {
  const { data } = useNotifications();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);

  async function openItem(id: string, link: string | null) {
    await api(`/notifications/${id}/read`, { method: 'POST' }).catch(() => undefined);
    void qc.invalidateQueries({ queryKey: ['notifications'] });
    setOpen(false);
    if (link) navigate(link);
  }

  async function readAll() {
    await api('/notifications/read-all', { method: 'POST' });
    void qc.invalidateQueries({ queryKey: ['notifications'] });
  }

  const unread = data?.unread ?? 0;
  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="relative rounded-lg p-2 text-stone-600 hover:bg-stone-100"
        aria-label={`Notificaciones${unread ? ` (${unread} sin leer)` : ''}`}
      >
        <Bell className="size-5" />
        {unread > 0 && (
          <span className="absolute top-1 right-1 flex min-w-4 items-center justify-center rounded-full bg-brand-600 px-1 text-[10px] font-semibold text-white">
            {unread > 99 ? '99+' : unread}
          </span>
        )}
      </button>
      {open && (
        <div className="absolute right-0 z-40 mt-2 w-80 overflow-hidden rounded-xl border border-stone-200 bg-white shadow-xl">
          <div className="flex items-center justify-between border-b border-stone-100 px-3 py-2">
            <p className="text-sm font-semibold">Notificaciones</p>
            {unread > 0 && (
              <button type="button" onClick={() => void readAll()} className="text-xs text-brand-700 hover:underline">
                Marcar todas como leídas
              </button>
            )}
          </div>
          <ul className="scroll-thin max-h-96 overflow-y-auto">
            {!data?.items.length && <li className="px-3 py-6 text-center text-sm text-stone-500">Sin notificaciones</li>}
            {data?.items.map((n) => (
              <li key={n.id}>
                <button
                  type="button"
                  onClick={() => void openItem(n.id, n.link)}
                  className={cx('block w-full px-3 py-2.5 text-left hover:bg-stone-50', !n.read_at && 'bg-brand-50/60')}
                >
                  <p className="flex items-start gap-2 text-sm font-medium text-stone-900">
                    {!n.read_at && <span className="mt-1.5 size-2 shrink-0 rounded-full bg-brand-600" />}
                    {n.title}
                  </p>
                  {n.body && <p className="mt-0.5 line-clamp-2 text-xs text-stone-600">{n.body}</p>}
                  <p className="mt-0.5 text-[11px] text-stone-400">{timeAgo(n.created_at)}</p>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function AppLayout() {
  const { user, can, logout, config } = useAuth();
  const connected = useRealtime();
  const [mobileOpen, setMobileOpen] = useState(false);
  const location = useLocation();
  useEffect(() => setMobileOpen(false), [location.pathname]);

  const isVisible = (item: NavItem) => (item.show ? item.show(can) : item.perm ? can(item.perm) : true);
  const devItem: NavItem | null = config?.simulatorEnabled && can('simulator:use') ? { to: '/simulador', label: 'Simulador', icon: FlaskConical } : null;

  const sidebar = (
    <nav className="flex h-full flex-col gap-1 p-3" aria-label="Navegación principal">
      <Link to="/" className="mb-4 flex items-center gap-2.5 px-2 pt-1">
        <img src="/favicon.svg" alt="" className="size-8" />
        <div className="leading-tight">
          <p className="text-sm font-semibold text-stone-900">Magnolia</p>
          <p className="text-[11px] text-stone-500">CRM de captación</p>
        </div>
      </Link>
      {NAV.map((group, gi) => {
        const items = group.items.filter(isVisible);
        if (!items.length) return null;
        return (
          <div key={gi} className="mb-2">
            {group.section && <p className="px-2 pt-3 pb-1 text-[11px] font-semibold tracking-wide text-stone-400 uppercase">{group.section}</p>}
            {items.map((item) => (
              <NavLink
                key={item.label}
                to={item.to}
                className={({ isActive }) =>
                  cx(
                    'flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium transition-colors',
                    isActive ? 'bg-brand-50 text-brand-800' : 'text-stone-600 hover:bg-stone-100 hover:text-stone-900',
                  )
                }
              >
                <item.icon className="size-[18px]" />
                {item.label}
              </NavLink>
            ))}
          </div>
        );
      })}
      {devItem && (
        <NavLink
          to={devItem.to}
          className={({ isActive }) =>
            cx('mt-auto flex items-center gap-2.5 rounded-lg border border-dashed px-2.5 py-2 text-sm', isActive ? 'border-brand-300 bg-brand-50 text-brand-800' : 'border-stone-300 text-stone-500 hover:bg-stone-100')
          }
        >
          <FlaskConical className="size-[18px]" />
          Simulador (desarrollo)
        </NavLink>
      )}
    </nav>
  );

  return (
    <div className="flex h-full">
      <aside className="hidden w-60 shrink-0 border-r border-stone-200 bg-white lg:block">{sidebar}</aside>
      {mobileOpen && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div className="absolute inset-0 bg-stone-900/40" onClick={() => setMobileOpen(false)} />
          <aside className="absolute inset-y-0 left-0 w-64 bg-white shadow-xl">
            <button type="button" className="absolute top-3 right-3 rounded p-1 text-stone-500" onClick={() => setMobileOpen(false)} aria-label="Cerrar menú">
              <X className="size-5" />
            </button>
            {sidebar}
          </aside>
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-stone-200 bg-white px-3 sm:px-5">
          <button type="button" className="rounded-lg p-2 text-stone-600 hover:bg-stone-100 lg:hidden" onClick={() => setMobileOpen(true)} aria-label="Abrir menú">
            <Menu className="size-5" />
          </button>
          <div className="flex items-center gap-2 text-xs text-stone-500">
            <span className={cx('size-2 rounded-full', connected ? 'bg-emerald-500' : 'bg-stone-300')} />
            <span className="hidden sm:inline">{connected ? 'En tiempo real' : 'Reconectando…'}</span>
            {config?.channelsMode === 'sandbox' && (
              <span className="ml-2 rounded-full bg-amber-100 px-2 py-0.5 font-medium text-amber-800" title="Los mensajes salientes no se envían a Meta">
                Modo sandbox
              </span>
            )}
          </div>
          <div className="ml-auto flex items-center gap-1">
            <NotificationsMenu />
            <Link to="/cuenta" className="flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-stone-100">
              <div className="flex size-8 items-center justify-center rounded-full bg-stone-200 text-stone-700">
                <UserRound className="size-4" />
              </div>
              <div className="hidden text-left leading-tight sm:block">
                <p className="text-sm font-medium text-stone-900">{user?.fullName}</p>
                <p className="text-[11px] text-stone-500">{user?.roleLabel}</p>
              </div>
            </Link>
            <button type="button" onClick={() => void logout()} className="rounded-lg p-2 text-stone-600 hover:bg-stone-100" aria-label="Cerrar sesión" title="Cerrar sesión">
              <LogOut className="size-5" />
            </button>
          </div>
        </header>
        <main className="min-h-0 flex-1 overflow-y-auto">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
