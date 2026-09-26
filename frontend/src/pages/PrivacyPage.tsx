import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FileText, Plus } from 'lucide-react';
import { useState } from 'react';
import { useToast } from '../components/toast';
import { Alert, Button, Card, Field, Modal, PageHeader, Spinner } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { fmtDateTime } from '../lib/format';

interface Policy {
  version: string;
  title: string;
  body: string;
  is_current: boolean;
  published_at: string;
}

export function PrivacyPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const { data, isLoading } = useQuery({ queryKey: ['policies'], queryFn: () => api<{ items: Policy[] }>('/privacy/policies').then((r) => r.items) });
  const [open, setOpen] = useState(false);
  const current = data?.find((p) => p.is_current);
  const [form, setForm] = useState({ version: '', title: '', body: '' });
  const [error, setError] = useState<string | null>(null);
  const publish = useMutation({
    mutationFn: () => api('/privacy/policies', { body: form }),
    onSuccess: () => {
      setOpen(false);
      void qc.invalidateQueries({ queryKey: ['policies'] });
      toast({ tone: 'success', title: `Política v${form.version} publicada` });
    },
    onError: (e) => setError(errorMessage(e)),
  });

  return (
    <div className="mx-auto max-w-5xl p-4 sm:p-6">
      <PageHeader
        title="Privacidad y protección de datos"
        description="Política vigente que acepta cada paciente en el formulario seguro (versión y fecha quedan registradas)."
        actions={
          <Button
            icon={<Plus className="size-4" />}
            onClick={() => {
              const [maj, min] = (current?.version ?? '1.0').split('.').map(Number);
              setForm({ version: `${maj}.${(min ?? 0) + 1}`, title: current?.title ?? '', body: current?.body ?? '' });
              setError(null);
              setOpen(true);
            }}
          >
            Nueva versión
          </Button>
        }
      />
      {isLoading ? (
        <Spinner className="py-12" />
      ) : (
        <div className="grid gap-4 lg:grid-cols-3">
          <Card title={current ? `${current.title} (v${current.version})` : 'Sin política vigente'} className="lg:col-span-2">
            {current ? <div className="scroll-thin max-h-[60vh] overflow-y-auto text-sm whitespace-pre-wrap text-stone-700">{current.body}</div> : <Alert tone="warning">Publica una política para habilitar el formulario seguro.</Alert>}
          </Card>
          <div className="space-y-4">
            <Card title="Historial de versiones">
              <ul className="space-y-2 text-sm">
                {data?.map((p) => (
                  <li key={p.version} className="flex items-center gap-2">
                    <FileText className="size-4 text-stone-400" />
                    <span className="font-medium">v{p.version}</span>
                    <span className="text-xs text-stone-500">{fmtDateTime(p.published_at)}</span>
                    {p.is_current && <span className="ml-auto rounded-full bg-emerald-50 px-2 text-[11px] text-emerald-800">Vigente</span>}
                  </li>
                ))}
              </ul>
            </Card>
            <Card title="Medidas activas">
              <ul className="list-disc space-y-1 pl-4 text-xs text-stone-600">
                <li>RUT cifrado con AES-256-GCM; búsquedas por índice ciego HMAC.</li>
                <li>RUT escrito por WhatsApp/Instagram/Facebook se oculta antes de guardarse.</li>
                <li>Bloqueo de mensajes que soliciten el RUT por redes sociales.</li>
                <li>Leads perdidos se anonimizan a los 12 meses.</li>
                <li>Auditoría de solo inserción con cadena de hashes (12+ meses).</li>
                <li>2FA obligatorio y bloqueo tras 5 intentos fallidos.</li>
              </ul>
            </Card>
          </div>
        </div>
      )}
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Publicar nueva versión"
        size="lg"
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)}>
              Cancelar
            </Button>
            <Button loading={publish.isPending} onClick={() => publish.mutate()}>
              Publicar
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          {error && <Alert tone="error">{error}</Alert>}
          <Alert tone="info">Los pacientes que ya aceptaron conservan el registro de la versión anterior. Los nuevos formularios mostrarán esta versión.</Alert>
          <div className="grid gap-3 sm:grid-cols-4">
            <Field label="Versión">{(id) => <input id={id} className="input" value={form.version} onChange={(e) => setForm({ ...form, version: e.target.value })} />}</Field>
            <div className="sm:col-span-3">
              <Field label="Título">{(id) => <input id={id} className="input" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />}</Field>
            </div>
          </div>
          <Field label="Texto de la política">{(id) => <textarea id={id} className="input font-mono text-xs" rows={16} value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} />}</Field>
        </div>
      </Modal>
    </div>
  );
}
