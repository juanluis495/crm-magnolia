import { useMutation, useQuery } from '@tanstack/react-query';
import { CircleCheck, Lock, ShieldCheck } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useParams } from 'react-router';
import { Alert, Button, Field, Spinner } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { fmtDateTime, formatRutInput, isValidRut } from '../lib/format';

interface ConsentForm {
  clinicName: string;
  firstName: string | null;
  expiresAt: string;
  policy: { version: string; title: string; body: string };
}

/**
 * Formulario seguro PÚBLICO (HU10): el paciente acepta la política de privacidad
 * e ingresa su RUT en un sitio propio de la clínica (HTTPS), nunca en redes sociales.
 */
export function ConsentPage() {
  const { token = '' } = useParams();
  const { data, isLoading, error } = useQuery({
    queryKey: ['consent-form', token],
    queryFn: () => api<ConsentForm>(`/public/consent/${encodeURIComponent(token)}`),
    retry: false,
  });
  const [rut, setRut] = useState('');
  const [accept, setAccept] = useState(false);
  const [touched, setTouched] = useState(false);
  const submit = useMutation({
    mutationFn: () => api(`/public/consent/${encodeURIComponent(token)}`, { body: { rut, accept, policyVersion: data?.policy.version } }),
  });
  const rutOk = isValidRut(rut);

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    setTouched(true);
    if (rutOk && accept) submit.mutate();
  }

  return (
    <div className="min-h-full bg-gradient-to-b from-brand-50 to-stone-50 px-4 py-8">
      <div className="mx-auto max-w-xl">
        <div className="mb-6 flex items-center gap-3">
          <img src="/favicon.svg" alt="" className="size-10" />
          <div>
            <p className="text-lg leading-tight font-semibold text-stone-900">{data?.clinicName ?? 'Odontología Magnolia'}</p>
            <p className="flex items-center gap-1 text-xs text-stone-500">
              <Lock className="size-3" /> Formulario seguro de la clínica
            </p>
          </div>
        </div>

        {isLoading ? (
          <Spinner className="py-16" />
        ) : error || !data ? (
          <div className="card p-6">
            <Alert tone="warning">{error ? errorMessage(error) : 'Enlace inválido.'}</Alert>
            <p className="mt-3 text-sm text-stone-600">Si necesitas un nuevo enlace, escríbenos por el mismo canal por el que nos contactaste.</p>
          </div>
        ) : submit.isSuccess ? (
          <div className="card flex flex-col items-center p-8 text-center">
            <CircleCheck className="size-12 text-emerald-600" />
            <h1 className="mt-3 text-lg font-semibold text-stone-900">¡Listo{data.firstName ? `, ${data.firstName}` : ''}!</h1>
            <p className="mt-1 text-sm text-stone-600">Recibimos tu autorización de forma segura. Te contactaremos para confirmar tu hora.</p>
            <p className="mt-4 text-xs text-stone-500">Ya puedes cerrar esta página.</p>
          </div>
        ) : (
          <form onSubmit={onSubmit} className="card space-y-5 p-6" noValidate>
            <div>
              <h1 className="text-lg font-semibold text-stone-900">Hola{data.firstName ? ` ${data.firstName}` : ''} 👋</h1>
              <p className="mt-1 text-sm text-stone-600">
                Para registrarte como paciente necesitamos tu RUT y tu autorización para tratar tus datos. Este formulario es la <strong>única vía</strong> en que la clínica te lo solicita: nunca lo pediremos por WhatsApp, Instagram ni Facebook.
              </p>
            </div>

            <div>
              <p className="label">
                {data.policy.title} (versión {data.policy.version})
              </p>
              <div className="scroll-thin max-h-64 overflow-y-auto rounded-lg border border-stone-200 bg-stone-50 p-3 text-xs leading-relaxed whitespace-pre-wrap text-stone-700" tabIndex={0}>
                {data.policy.body}
              </div>
            </div>

            <Field label="Tu RUT" error={touched && !rutOk ? 'Ingresa un RUT válido (ej: 12.345.678-5).' : null} hint="Se guarda cifrado y solo lo usa la clínica para registrarte como paciente.">
              {(id) => (
                <input
                  id={id}
                  className="input font-mono text-base"
                  inputMode="text"
                  autoComplete="off"
                  placeholder="12.345.678-5"
                  value={rut}
                  onChange={(e) => setRut(formatRutInput(e.target.value))}
                  onBlur={() => setTouched(true)}
                />
              )}
            </Field>

            <label className="flex items-start gap-2.5 text-sm text-stone-700">
              <input type="checkbox" className="mt-0.5 size-4 accent-brand-700" checked={accept} onChange={(e) => setAccept(e.target.checked)} />
              <span>
                He leído y <strong>acepto la política de privacidad</strong> y autorizo a {data.clinicName} a tratar mis datos para coordinar mi atención.
              </span>
            </label>
            {touched && !accept && <p className="-mt-3 text-xs text-red-700">Debes aceptar la política para continuar.</p>}

            {submit.error && <Alert tone="error">{errorMessage(submit.error)}</Alert>}

            <Button type="submit" className="w-full py-2.5" loading={submit.isPending} icon={<ShieldCheck className="size-4" />}>
              Enviar de forma segura
            </Button>
            <p className="text-center text-xs text-stone-500">Enlace personal de un solo uso · vence el {fmtDateTime(data.expiresAt)}</p>
          </form>
        )}
      </div>
    </div>
  );
}
