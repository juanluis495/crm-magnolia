import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, KeyRound, Lock, LockOpen, Plus, ShieldOff, UserCog } from 'lucide-react';
import { useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import { useToast } from '../components/toast';
import { Alert, Button, cx, EmptyState, Field, Modal, PageHeader, Spinner } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { fmtDateTime, ROLE_LABEL } from '../lib/format';
import type { Role } from '../lib/types';

interface UserRow {
  id: string;
  email: string;
  fullName: string;
  role: Role;
  isActive: boolean;
  totpEnabled: boolean;
  mustChangePassword: boolean;
  locked: boolean;
  lastLoginAt: string | null;
}

const ROLE_HELP: Record<Role, string> = {
  admin: 'Acceso total: usuarios, métricas, auditoría, privacidad.',
  recepcionista: 'Bandeja, leads, seguimientos, consentimiento y Dentalink. Ve el RUT enmascarado.',
  odontologo: 'Solo lectura del historial de pacientes derivados (cita agendada).',
};

function TempPasswordModal({ value, onClose }: { value: { email: string; password: string } | null; onClose: () => void }) {
  const toast = useToast();
  return (
    <Modal open={Boolean(value)} onClose={onClose} title="Contraseña temporal" size="sm" footer={<Button onClick={onClose}>Entendido</Button>}>
      {value && (
        <div className="space-y-3 text-sm">
          <Alert tone="warning">Se muestra una sola vez. Entrégala por un canal seguro (en persona). Al ingresar, {value.email} deberá cambiarla y configurar la verificación en dos pasos.</Alert>
          <div className="flex gap-2">
            <code className="flex-1 rounded-lg bg-stone-100 px-3 py-2 font-mono text-base">{value.password}</code>
            <Button
              variant="secondary"
              icon={<Copy className="size-4" />}
              onClick={() => {
                void navigator.clipboard.writeText(value.password);
                toast({ tone: 'success', title: 'Copiada' });
              }}
              aria-label="Copiar contraseña"
            />
          </div>
        </div>
      )}
    </Modal>
  );
}

export function UsersPage() {
  const { user: me } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const [createOpen, setCreateOpen] = useState(false);
  const [form, setForm] = useState({ email: '', fullName: '', role: 'recepcionista' as Role });
  const [createError, setCreateError] = useState<string | null>(null);
  const [temp, setTemp] = useState<{ email: string; password: string } | null>(null);

  const { data, isLoading } = useQuery({ queryKey: ['users'], queryFn: () => api<{ items: UserRow[] }>('/users').then((r) => r.items) });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['users'] });

  const create = useMutation({
    mutationFn: () => api<{ user: UserRow; temporaryPassword: string }>('/users', { body: form }),
    onSuccess: (r) => {
      setCreateOpen(false);
      setForm({ email: '', fullName: '', role: 'recepcionista' });
      setTemp({ email: r.user.email, password: r.temporaryPassword });
      refresh();
    },
    onError: (e) => setCreateError(errorMessage(e)),
  });

  const patch = useMutation({
    mutationFn: (v: { id: string; body: Partial<{ role: Role; isActive: boolean }> }) => api(`/users/${v.id}`, { method: 'PATCH', body: v.body }),
    onSuccess: () => {
      refresh();
      toast({ tone: 'success', title: 'Usuario actualizado', body: 'Sus sesiones abiertas se cerraron si cambió el rol o el acceso.' });
    },
    onError: (e) => toast({ tone: 'error', title: 'No se pudo actualizar', body: errorMessage(e) }),
  });

  const action = useMutation({
    mutationFn: (v: { id: string; email: string; kind: 'reset-password' | 'reset-2fa' | 'unlock' }) =>
      api<{ temporaryPassword?: string }>(`/users/${v.id}/${v.kind}`, { method: 'POST' }).then((r) => ({ ...v, r })),
    onSuccess: ({ kind, email, r }) => {
      refresh();
      if (kind === 'reset-password' && r.temporaryPassword) setTemp({ email, password: r.temporaryPassword });
      else toast({ tone: 'success', title: kind === 'reset-2fa' ? '2FA reiniciado' : 'Cuenta desbloqueada' });
    },
    onError: (e) => toast({ tone: 'error', title: 'Acción fallida', body: errorMessage(e) }),
  });

  return (
    <div className="mx-auto max-w-6xl p-4 sm:p-6">
      <PageHeader
        title="Usuarios y roles"
        description="Control de acceso por rol con mínimo privilegio. Todas las acciones quedan auditadas."
        actions={
          <Button icon={<Plus className="size-4" />} onClick={() => setCreateOpen(true)}>
            Nuevo usuario
          </Button>
        }
      />
      <div className="card overflow-x-auto">
        {isLoading ? (
          <Spinner className="py-12" />
        ) : !data?.length ? (
          <EmptyState icon={<UserCog className="size-5" />} title="Sin usuarios" />
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-stone-50 text-left text-xs text-stone-500">
              <tr>
                <th className="px-4 py-2.5 font-medium">Usuario</th>
                <th className="px-4 py-2.5 font-medium">Rol</th>
                <th className="px-4 py-2.5 font-medium">Seguridad</th>
                <th className="px-4 py-2.5 font-medium">Último ingreso</th>
                <th className="px-4 py-2.5 text-right font-medium">Acciones</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-stone-100">
              {data.map((u) => {
                const self = u.id === me?.id;
                return (
                  <tr key={u.id} className={cx(!u.isActive && 'bg-stone-50 text-stone-400')}>
                    <td className="px-4 py-3">
                      <p className="font-medium text-stone-900">
                        {u.fullName} {self && <span className="text-xs font-normal text-stone-500">(tú)</span>}
                      </p>
                      <p className="text-xs text-stone-500">{u.email}</p>
                    </td>
                    <td className="px-4 py-3">
                      <select
                        className="input w-auto py-1"
                        value={u.role}
                        disabled={self || !u.isActive || patch.isPending}
                        onChange={(e) => patch.mutate({ id: u.id, body: { role: e.target.value as Role } })}
                        aria-label={`Rol de ${u.fullName}`}
                      >
                        {Object.entries(ROLE_LABEL).map(([k, v]) => (
                          <option key={k} value={k}>
                            {v}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap gap-1 text-[11px]">
                        {!u.isActive && <span className="rounded-full bg-stone-200 px-2 py-0.5 text-stone-700">Desactivado</span>}
                        {u.locked && <span className="rounded-full bg-red-100 px-2 py-0.5 text-red-800">Bloqueado</span>}
                        <span className={cx('rounded-full px-2 py-0.5', u.totpEnabled ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-800')}>{u.totpEnabled ? '2FA activo' : '2FA pendiente'}</span>
                        {u.mustChangePassword && <span className="rounded-full bg-amber-50 px-2 py-0.5 text-amber-800">Clave temporal</span>}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-xs text-stone-500">{fmtDateTime(u.lastLoginAt)}</td>
                    <td className="px-4 py-3">
                      <div className="flex justify-end gap-1">
                        {u.locked && (
                          <Button size="sm" variant="ghost" icon={<LockOpen className="size-4" />} onClick={() => action.mutate({ id: u.id, email: u.email, kind: 'unlock' })} title="Desbloquear" aria-label="Desbloquear" />
                        )}
                        {!self && (
                          <>
                            <Button size="sm" variant="ghost" icon={<KeyRound className="size-4" />} onClick={() => action.mutate({ id: u.id, email: u.email, kind: 'reset-password' })} title="Restablecer contraseña" aria-label="Restablecer contraseña" />
                            <Button size="sm" variant="ghost" icon={<ShieldOff className="size-4" />} onClick={() => action.mutate({ id: u.id, email: u.email, kind: 'reset-2fa' })} title="Reiniciar 2FA" aria-label="Reiniciar 2FA" />
                            <Button
                              size="sm"
                              variant={u.isActive ? 'ghost' : 'subtle'}
                              icon={<Lock className="size-4" />}
                              onClick={() => patch.mutate({ id: u.id, body: { isActive: !u.isActive } })}
                            >
                              {u.isActive ? 'Desactivar' : 'Activar'}
                            </Button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Nuevo usuario"
        footer={
          <>
            <Button variant="secondary" onClick={() => setCreateOpen(false)}>
              Cancelar
            </Button>
            <Button loading={create.isPending} disabled={!form.email || form.fullName.trim().length < 2} onClick={() => create.mutate()}>
              Crear usuario
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          {createError && <Alert tone="error">{createError}</Alert>}
          <Field label="Nombre completo">{(id) => <input id={id} className="input" value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} />}</Field>
          <Field label="Correo">{(id) => <input id={id} type="email" className="input" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />}</Field>
          <Field label="Rol" hint={ROLE_HELP[form.role]}>
            {(id) => (
              <select id={id} className="input" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as Role })}>
                {Object.entries(ROLE_LABEL).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <p className="text-xs text-stone-500">Se generará una contraseña temporal. En su primer ingreso deberá cambiarla y activar la verificación en dos pasos.</p>
        </div>
      </Modal>
      <TempPasswordModal value={temp} onClose={() => setTemp(null)} />
    </div>
  );
}
