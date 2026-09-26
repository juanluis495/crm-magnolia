import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CalendarPlus, Copy, FileLock2, Send } from 'lucide-react';
import { useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import { api, errorMessage } from '../lib/api';
import { LOST_REASON_LABEL, STATUS_LABEL, STATUS_ORDER, fmtDateTime } from '../lib/format';
import { useStaff } from '../lib/queries';
import type { Lead, LeadStatus, LostReason } from '../lib/types';
import { useToast } from './toast';
import { Alert, Button, Field, Modal } from './ui';

export function invalidateLead(qc: ReturnType<typeof useQueryClient>, id: string) {
  void qc.invalidateQueries({ queryKey: ['lead', id] });
  void qc.invalidateQueries({ queryKey: ['timeline', id] });
  void qc.invalidateQueries({ queryKey: ['board'] });
  void qc.invalidateQueries({ queryKey: ['leads'] });
  void qc.invalidateQueries({ queryKey: ['conversations'] });
}

/** Modal para marcar un lead como perdido: el motivo es obligatorio (RF4, HU06). */
export function LostReasonModal({ open, onClose, onConfirm, busy }: { open: boolean; onClose: () => void; onConfirm: (reason: LostReason, note: string) => void; busy?: boolean }) {
  const [reason, setReason] = useState<LostReason | ''>('');
  const [note, setNote] = useState('');
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Marcar como perdido"
      size="sm"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancelar
          </Button>
          <Button variant="danger" disabled={!reason} loading={busy} onClick={() => reason && onConfirm(reason, note)}>
            Marcar perdido
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="Motivo de pérdida (obligatorio)">
          {(id) => (
            <select id={id} className="input" value={reason} onChange={(e) => setReason(e.target.value as LostReason)}>
              <option value="">Selecciona un motivo…</option>
              {Object.entries(LOST_REASON_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Comentario (opcional)" hint="No registres información clínica ni diagnósticos.">
          {(id) => <textarea id={id} className="input" rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />}
        </Field>
      </div>
    </Modal>
  );
}

export function useStatusMutation(leadId: string) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (body: { status: LeadStatus; lostReason?: LostReason; note?: string }) => api<{ lead: Lead }>(`/leads/${leadId}/status`, { body }),
    onSuccess: (r) => {
      invalidateLead(qc, leadId);
      toast({ tone: 'success', title: `Estado: ${STATUS_LABEL[r.lead.status]}` });
    },
    onError: (e) => toast({ tone: 'error', title: 'No se pudo cambiar el estado', body: errorMessage(e) }),
  });
}

export function StatusSelect({ lead, disabled }: { lead: Lead; disabled?: boolean }) {
  const m = useStatusMutation(lead.id);
  const [askLost, setAskLost] = useState(false);
  return (
    <>
      <select
        aria-label="Estado del lead"
        className="input w-auto py-1.5"
        value={lead.status}
        disabled={disabled || m.isPending}
        onChange={(e) => {
          const s = e.target.value as LeadStatus;
          if (s === 'perdido') setAskLost(true);
          else m.mutate({ status: s });
        }}
      >
        {STATUS_ORDER.map((s) => (
          <option key={s} value={s}>
            {STATUS_LABEL[s]}
          </option>
        ))}
      </select>
      <LostReasonModal
        open={askLost}
        busy={m.isPending}
        onClose={() => setAskLost(false)}
        onConfirm={(reason, note) => m.mutate({ status: 'perdido', lostReason: reason, note: note || undefined }, { onSuccess: () => setAskLost(false) })}
      />
    </>
  );
}

/** Formulario seguro de consentimiento + RUT (RF6): genera el enlace y lo envía por el canal del paciente. */
export function ConsentLinkButton({ lead, size = 'md' }: { lead: Lead; size?: 'sm' | 'md' }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [result, setResult] = useState<{ url: string; sent: boolean; reason: string | null; expiresAt: string } | null>(null);
  const m = useMutation({
    mutationFn: () => api<{ url: string; sent: boolean; reason: string | null; expiresAt: string }>(`/leads/${lead.id}/consent-link`, { body: { send: true } }),
    onSuccess: (r) => {
      setResult(r);
      invalidateLead(qc, lead.id);
      void qc.invalidateQueries({ queryKey: ['messages'] });
      toast({ tone: r.sent ? 'success' : 'info', title: r.sent ? 'Formulario seguro enviado al paciente' : 'Enlace generado' });
    },
    onError: (e) => toast({ tone: 'error', title: 'No se pudo generar el enlace', body: errorMessage(e) }),
  });
  return (
    <>
      <Button variant="subtle" size={size} icon={<FileLock2 className="size-4" />} loading={m.isPending} onClick={() => m.mutate()} disabled={lead.doNotContact}>
        {lead.consentAt ? 'Reenviar formulario seguro' : 'Enviar formulario seguro'}
      </Button>
      <Modal open={Boolean(result)} onClose={() => setResult(null)} title="Formulario seguro" size="md">
        {result && (
          <div className="space-y-3 text-sm">
            {result.sent ? (
              <Alert tone="success">El enlace se envió por el chat del paciente. Cuando lo complete recibirás una notificación.</Alert>
            ) : (
              <Alert tone="warning">{result.reason ?? 'No se pudo enviar automáticamente.'} Puedes copiar el enlace y compartirlo por otro medio oficial.</Alert>
            )}
            <div className="flex gap-2">
              <input readOnly className="input font-mono text-xs" value={result.url} onFocus={(e) => e.target.select()} />
              <Button
                variant="secondary"
                icon={<Copy className="size-4" />}
                onClick={() => {
                  void navigator.clipboard.writeText(result.url);
                  toast({ tone: 'success', title: 'Enlace copiado' });
                }}
              >
                Copiar
              </Button>
            </div>
            <p className="text-xs text-stone-500">Enlace de un solo uso. Vence el {fmtDateTime(result.expiresAt)}.</p>
          </div>
        )}
      </Modal>
    </>
  );
}

export function FollowupButton({ leadId, size = 'md' }: { leadId: string; size?: 'sm' | 'md' }) {
  const { user } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const staff = useStaff();
  const [open, setOpen] = useState(false);
  const tomorrow = new Date(Date.now() + 86_400_000);
  tomorrow.setHours(10, 0, 0, 0);
  const localIso = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  const [dueAt, setDueAt] = useState(localIso(tomorrow));
  const [note, setNote] = useState('');
  const [assignedTo, setAssignedTo] = useState(user?.id ?? '');
  const [error, setError] = useState<string | null>(null);

  const m = useMutation({
    mutationFn: () => api(`/leads/${leadId}/followups`, { body: { dueAt: new Date(dueAt).toISOString(), note, assignedTo: assignedTo || null } }),
    onSuccess: () => {
      setOpen(false);
      setNote('');
      void qc.invalidateQueries({ queryKey: ['followups'] });
      void qc.invalidateQueries({ queryKey: ['timeline', leadId] });
      toast({ tone: 'success', title: 'Seguimiento programado' });
    },
    onError: (e) => setError(errorMessage(e)),
  });

  return (
    <>
      <Button variant="secondary" size={size} icon={<CalendarPlus className="size-4" />} onClick={() => setOpen(true)}>
        Programar seguimiento
      </Button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Programar seguimiento"
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)}>
              Cancelar
            </Button>
            <Button loading={m.isPending} disabled={!note.trim() || !dueAt} onClick={() => m.mutate()} icon={<Send className="size-4" />}>
              Guardar
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          {error && <Alert tone="error">{error}</Alert>}
          <Field label="Fecha y hora del recordatorio">{(id) => <input id={id} type="datetime-local" className="input" value={dueAt} min={localIso(new Date())} onChange={(e) => setDueAt(e.target.value)} />}</Field>
          <Field label="Nota">
            {(id) => <textarea id={id} className="input" rows={3} maxLength={500} placeholder="Ej: llamar para confirmar interés en evaluación" value={note} onChange={(e) => setNote(e.target.value)} />}
          </Field>
          <Field label="Responsable">
            {(id) => (
              <select id={id} className="input" value={assignedTo} onChange={(e) => setAssignedTo(e.target.value)}>
                {staff.data?.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.fullName}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </div>
      </Modal>
    </>
  );
}
