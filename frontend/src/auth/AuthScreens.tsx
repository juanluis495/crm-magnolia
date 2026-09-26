import { KeyRound, LockKeyhole, ShieldCheck, Smartphone } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Alert, Button, Field, Spinner } from '../components/ui';
import { api, ApiError, errorMessage } from '../lib/api';
import { useAuth } from './AuthContext';

function Brand() {
  return (
    <div className="mb-6 flex items-center gap-3">
      <img src="/favicon.svg" alt="" className="size-10" />
      <div>
        <p className="text-lg leading-tight font-semibold text-stone-900">Odontología Magnolia</p>
        <p className="text-xs text-stone-500">CRM de captación omnicanal</p>
      </div>
    </div>
  );
}

function Shell({ title, subtitle, icon, children }: { title: string; subtitle?: ReactNode; icon: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-full items-center justify-center bg-gradient-to-br from-brand-50 via-stone-50 to-stone-100 px-4 py-10">
      <div className="w-full max-w-md">
        <Brand />
        <div className="card p-6 shadow-sm">
          <div className="mb-5 flex items-start gap-3">
            <div className="rounded-lg bg-brand-50 p-2 text-brand-700">{icon}</div>
            <div>
              <h1 className="text-base font-semibold text-stone-900">{title}</h1>
              {subtitle && <p className="mt-0.5 text-sm text-stone-500">{subtitle}</p>}
            </div>
          </div>
          {children}
        </div>
        <p className="mt-4 text-center text-xs text-stone-500">
          Acceso restringido al personal autorizado. Toda actividad queda registrada.
        </p>
      </div>
    </div>
  );
}

export function LoginScreen() {
  const { login } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(email, password);
    } catch (err) {
      setError(errorMessage(err));
      setPassword('');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell title="Iniciar sesión" subtitle="Ingresa con tu correo institucional." icon={<LockKeyhole className="size-5" />}>
      <form onSubmit={submit} className="space-y-4" noValidate>
        {error && <Alert tone="error">{error}</Alert>}
        <Field label="Correo electrónico">
          {(id) => <input id={id} type="email" autoComplete="username" required className="input" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />}
        </Field>
        <Field label="Contraseña">
          {(id) => <input id={id} type="password" autoComplete="current-password" required className="input" value={password} onChange={(e) => setPassword(e.target.value)} />}
        </Field>
        <Button type="submit" className="w-full" loading={busy} disabled={!email || !password}>
          Continuar
        </Button>
      </form>
    </Shell>
  );
}

function CodeInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <Field label="Código de 6 dígitos">
      {(id) => (
        <input
          id={id}
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          className="input text-center font-mono text-2xl tracking-[0.5em]"
          value={value}
          onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 6))}
          autoFocus
        />
      )}
    </Field>
  );
}

export function MfaScreen({ setup }: { setup: boolean }) {
  const { refresh, logout, email } = useAuth();
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [enroll, setEnroll] = useState<{ qrDataUrl: string; secret: string } | null>(null);
  const [showSecret, setShowSecret] = useState(false);

  // Una sola solicitud por montaje: cada llamada genera un secreto nuevo y el QR debe coincidir con el guardado.
  const requested = useRef(false);
  useEffect(() => {
    if (!setup || requested.current) return;
    requested.current = true;
    api<{ qrDataUrl: string; secret: string }>('/auth/2fa/setup', { method: 'POST' })
      .then(setEnroll)
      .catch((e) => setError(errorMessage(e)));
  }, [setup]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api('/auth/2fa/verify', { body: { code } });
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
      setCode('');
      if (err instanceof ApiError && err.status === 423) setTimeout(() => void logout(), 4000);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell
      title={setup ? 'Configura la verificación en dos pasos' : 'Verificación en dos pasos'}
      subtitle={setup ? 'Es obligatoria para proteger los datos de los pacientes.' : `Ingresa el código de tu aplicación autenticadora (${email ?? ''}).`}
      icon={<ShieldCheck className="size-5" />}
    >
      <form onSubmit={submit} className="space-y-4">
        {error && <Alert tone="error">{error}</Alert>}
        {setup && (
          <div className="space-y-3">
            <ol className="list-decimal space-y-1 pl-5 text-sm text-stone-600">
              <li>
                Instala <strong>Google Authenticator</strong>, <strong>Microsoft Authenticator</strong> o similar en tu celular.
              </li>
              <li>Escanea este código QR con la aplicación.</li>
              <li>Escribe el código de 6 dígitos que aparece.</li>
            </ol>
            <div className="flex flex-col items-center gap-2 rounded-xl border border-stone-200 bg-stone-50 p-4">
              {enroll ? <img src={enroll.qrDataUrl} alt="Código QR para la aplicación autenticadora" className="size-48 rounded-lg bg-white p-1" /> : <Spinner />}
              {enroll && (
                <button type="button" className="text-xs text-brand-700 underline" onClick={() => setShowSecret((v) => !v)}>
                  {showSecret ? 'Ocultar clave' : '¿No puedes escanear? Ver clave manual'}
                </button>
              )}
              {enroll && showSecret && <code className="rounded bg-white px-2 py-1 font-mono text-xs break-all text-stone-800">{enroll.secret}</code>}
            </div>
          </div>
        )}
        <CodeInput value={code} onChange={setCode} />
        <Button type="submit" className="w-full" loading={busy} disabled={code.length !== 6} icon={<Smartphone className="size-4" />}>
          Verificar
        </Button>
        <button type="button" onClick={() => void logout()} className="w-full text-center text-sm text-stone-500 hover:text-stone-800">
          Cancelar y volver
        </button>
      </form>
    </Shell>
  );
}

export function PasswordRules() {
  return (
    <ul className="list-disc space-y-0.5 pl-5 text-xs text-stone-500">
      <li>Al menos 12 caracteres (o una frase de 16+ caracteres).</li>
      <li>Combina mayúsculas, minúsculas, números y símbolos.</li>
      <li>Sin palabras obvias (clínica, magnolia, tu correo…).</li>
    </ul>
  );
}

export function ChangePasswordForm({ onDone, submitLabel = 'Cambiar contraseña' }: { onDone: () => void; submitLabel?: string }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mismatch = confirm.length > 0 && next !== confirm;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (mismatch) return;
    setBusy(true);
    setError(null);
    try {
      await api('/auth/change-password', { body: { currentPassword: current, newPassword: next } });
      setCurrent('');
      setNext('');
      setConfirm('');
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      {error && <Alert tone="error">{error}</Alert>}
      <Field label="Contraseña actual">
        {(id) => <input id={id} type="password" autoComplete="current-password" className="input" value={current} onChange={(e) => setCurrent(e.target.value)} />}
      </Field>
      <Field label="Nueva contraseña">
        {(id) => <input id={id} type="password" autoComplete="new-password" className="input" value={next} onChange={(e) => setNext(e.target.value)} />}
      </Field>
      <Field label="Repite la nueva contraseña" error={mismatch ? 'Las contraseñas no coinciden.' : null}>
        {(id) => <input id={id} type="password" autoComplete="new-password" className="input" value={confirm} onChange={(e) => setConfirm(e.target.value)} />}
      </Field>
      <PasswordRules />
      <Button type="submit" className="w-full" loading={busy} disabled={!current || !next || next !== confirm}>
        {submitLabel}
      </Button>
    </form>
  );
}

export function ForcedPasswordChange() {
  const { refresh, logout } = useAuth();
  return (
    <Shell title="Crea tu contraseña personal" subtitle="La contraseña temporal debe reemplazarse antes de continuar." icon={<KeyRound className="size-5" />}>
      <ChangePasswordForm onDone={() => void refresh()} submitLabel="Guardar y entrar" />
      <button type="button" onClick={() => void logout()} className="mt-3 w-full text-center text-sm text-stone-500 hover:text-stone-800">
        Cerrar sesión
      </button>
    </Shell>
  );
}
