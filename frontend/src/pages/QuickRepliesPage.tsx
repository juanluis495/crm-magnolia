import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MessageSquareText, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useToast } from '../components/toast';
import { Alert, Button, EmptyState, Field, Modal, PageHeader, Spinner, Toggle } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import type { QuickReply } from '../lib/types';

const EMPTY = { shortcut: '', title: '', body: '', isActive: true };

export function QuickRepliesPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const [editing, setEditing] = useState<(typeof EMPTY & { id?: string }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { data, isLoading } = useQuery({
    queryKey: ['quick-replies', 'all'],
    queryFn: () => api<{ items: QuickReply[] }>('/quick-replies', { query: { all: true } }).then((r) => r.items),
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['quick-replies'] });

  const save = useMutation({
    mutationFn: (v: typeof EMPTY & { id?: string }) =>
      v.id ? api(`/quick-replies/${v.id}`, { method: 'PUT', body: v }) : api('/quick-replies', { body: v }),
    onSuccess: () => {
      setEditing(null);
      refresh();
      toast({ tone: 'success', title: 'Respuesta rápida guardada' });
    },
    onError: (e) => setError(errorMessage(e)),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/quick-replies/${id}`, { method: 'DELETE' }),
    onSuccess: refresh,
  });

  return (
    <div className="mx-auto max-w-4xl p-4 sm:p-6">
      <PageHeader
        title="Respuestas rápidas"
        description={<>En la bandeja, escribe «/» seguido del atajo (por ejemplo <code className="rounded bg-stone-100 px-1">/precio</code>) para insertar el texto.</>}
        actions={
          <Button
            icon={<Plus className="size-4" />}
            onClick={() => {
              setError(null);
              setEditing({ ...EMPTY });
            }}
          >
            Nueva respuesta
          </Button>
        }
      />
      <div className="card">
        {isLoading ? (
          <Spinner className="py-12" />
        ) : !data?.length ? (
          <EmptyState icon={<MessageSquareText className="size-5" />} title="Sin respuestas rápidas" />
        ) : (
          <ul className="divide-y divide-stone-100">
            {data.map((q) => (
              <li key={q.id} className="flex items-start gap-3 px-4 py-3">
                <code className="mt-0.5 shrink-0 rounded-md bg-brand-50 px-2 py-0.5 font-mono text-sm font-semibold text-brand-800">{q.shortcut}</code>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-stone-900">
                    {q.title} {!q.isActive && <span className="ml-1 rounded bg-stone-100 px-1.5 text-[11px] font-normal text-stone-500">Inactiva</span>}
                  </p>
                  <p className="mt-0.5 text-sm whitespace-pre-wrap text-stone-600">{q.body}</p>
                </div>
                <div className="flex gap-1">
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<Pencil className="size-4" />}
                    aria-label="Editar"
                    onClick={() => {
                      setError(null);
                      setEditing({ id: q.id, shortcut: q.shortcut, title: q.title, body: q.body, isActive: q.isActive });
                    }}
                  />
                  <Button size="sm" variant="ghost" icon={<Trash2 className="size-4" />} aria-label="Eliminar" onClick={() => confirm(`¿Eliminar ${q.shortcut}?`) && remove.mutate(q.id)} />
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
      <Modal
        open={Boolean(editing)}
        onClose={() => setEditing(null)}
        title={editing?.id ? 'Editar respuesta rápida' : 'Nueva respuesta rápida'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setEditing(null)}>
              Cancelar
            </Button>
            <Button loading={save.isPending} disabled={!editing?.shortcut || !editing?.title || !editing?.body} onClick={() => editing && save.mutate(editing)}>
              Guardar
            </Button>
          </>
        }
      >
        {editing && (
          <div className="space-y-3">
            {error && <Alert tone="error">{error}</Alert>}
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Atajo">{(id) => <input id={id} className="input font-mono" placeholder="/precio" value={editing.shortcut} onChange={(e) => setEditing({ ...editing, shortcut: e.target.value })} />}</Field>
              <div className="sm:col-span-2">
                <Field label="Título">{(id) => <input id={id} className="input" value={editing.title} onChange={(e) => setEditing({ ...editing, title: e.target.value })} />}</Field>
              </div>
            </div>
            <Field label="Texto" hint="Nunca incluyas solicitudes de RUT: el sistema bloquea ese tipo de mensajes por redes sociales.">
              {(id) => <textarea id={id} className="input" rows={5} maxLength={2000} value={editing.body} onChange={(e) => setEditing({ ...editing, body: e.target.value })} />}
            </Field>
            <Toggle checked={editing.isActive} onChange={(v) => setEditing({ ...editing, isActive: v })} label="Activa" />
          </div>
        )}
      </Modal>
    </div>
  );
}
