import { KeyRound, ShieldCheck } from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { ChangePasswordForm } from '../auth/AuthScreens';
import { useToast } from '../components/toast';
import { Card, PageHeader } from '../components/ui';

export function AccountPage() {
  const { user, config } = useAuth();
  const toast = useToast();
  return (
    <div className="mx-auto max-w-3xl p-4 sm:p-6">
      <PageHeader title="Mi cuenta" />
      <div className="grid gap-4 md:grid-cols-2">
        <Card title="Datos">
          <dl className="space-y-2 text-sm">
            <div>
              <dt className="text-xs text-stone-500">Nombre</dt>
              <dd>{user?.fullName}</dd>
            </div>
            <div>
              <dt className="text-xs text-stone-500">Correo</dt>
              <dd>{user?.email}</dd>
            </div>
            <div>
              <dt className="text-xs text-stone-500">Rol</dt>
              <dd>{user?.roleLabel}</dd>
            </div>
          </dl>
          <div className="mt-4 flex items-start gap-2 rounded-lg bg-emerald-50 p-3 text-xs text-emerald-900">
            <ShieldCheck className="size-4 shrink-0" />
            <p>
              Verificación en dos pasos activa. La sesión se cierra tras {config?.idleMinutes ?? 30} minutos de inactividad. Si pierdes tu teléfono, pide a un administrador que reinicie tu 2FA.
            </p>
          </div>
        </Card>
        <Card title={<span className="flex items-center gap-1.5"><KeyRound className="size-4" /> Cambiar contraseña</span>}>
          <ChangePasswordForm onDone={() => toast({ tone: 'success', title: 'Contraseña actualizada', body: 'Se cerraron tus otras sesiones abiertas.' })} />
        </Card>
      </div>
    </div>
  );
}
