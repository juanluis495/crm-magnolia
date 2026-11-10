import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  CalendarCheck,
  CalendarClock,
  CircleCheck,
  Download,
  Eye,
  EyeOff,
  History,
  LoaderCircle,
  MessageSquare,
  RefreshCw,
  ShieldCheck,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useAuth } from '../auth/AuthContext';
import { Avatar, ChannelBadge, ChannelIcon, StatusBadge } from '../components/badges';
import { ConsentLinkButton, FollowupButton, invalidateLead, StatusSelect } from '../components/leadActions';
import { MediaAttachment } from '../components/MediaAttachment';
import { useToast } from '../components/toast';
import { Alert, Button, Card, cx, EmptyState, Field, Modal, Spinner, Toggle } from '../components/ui';
import { api, download, errorMessage } from '../lib/api';
import {
  CHANNEL_LABEL,
  fmtDateTime,
  formatAmountInput,
  formatRutInput,
  INQUIRY_LABEL,
  isValidRut,
  LOST_REASON_LABEL,
  minutesLabel,
  parseAmountInput,
  STATUS_LABEL,
  todayChile,
} from '../lib/format';
import { useLead, useStaff, useTimeline } from '../lib/queries';
import type { Channel, Followup, Lead, LeadStatus, LostReason, MessageMedia, TimelineItem } from '../lib/types';

function ContactCard({ lead, readOnly }: { lead: Lead; readOnly: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const staff = useStaff(!readOnly);
  const initial = {
    fullName: lead.fullName ?? '',
    phone: lead.phone ?? '',
    email: lead.email ?? '',
    campaign: lead.campaign ?? '',
    inquiryReason: lead.inquiryReason ?? '',
    assignedTo: lead.assignedTo ?? '',
    treatmentAmount: lead.treatmentAmount === null ? '' : formatAmountInput(String(lead.treatmentAmount)),
  };
  const [form, setForm] = useState(initial);
  useEffect(() => setForm(initial), [lead.updatedAt]);
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);

  const save = useMutation({
    mutationFn: (patch: Record<string, unknown>) => api<{ lead: Lead }>(`/leads/${lead.id}`, { method: 'PATCH', body: patch }),
    onSuccess: () => {
      invalidateLead(qc, lead.id);
      toast({ tone: 'success', title: 'Datos actualizados' });
    },
    onError: (e) => toast({ tone: 'error', title: 'No se pudo guardar', body: errorMessage(e) }),
  });

  function submit() {
    const patch: Record<string, unknown> = {};
    for (const k of Object.keys(form) as Array<keyof typeof form>) {
      if (form[k] !== initial[k]) patch[k] = k === 'treatmentAmount' ? parseAmountInput(form[k]) : form[k] === '' ? null : form[k];
    }
    save.mutate(patch);
  }

  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));

  if (readOnly) {
    return (
      <Card title="Datos de contacto">
        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          {[
            ['Teléfono', lead.phone],
            ['Correo', lead.email],
            ['Motivo de consulta', lead.inquiryReason ? INQUIRY_LABEL[lead.inquiryReason] : null],
            ['Cita', fmtDateTime(lead.appointmentAt)],
          ].map(([k, v]) => (
            <div key={k}>
              <dt className="text-xs text-stone-500">{k}</dt>
              <dd className="text-stone-900">{v ?? '—'}</dd>
            </div>
          ))}
        </dl>
      </Card>
    );
  }

  return (
    <Card
      title="Datos de contacto"
      actions={
        dirty && (
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" onClick={() => setForm(initial)}>
              Descartar
            </Button>
            <Button size="sm" loading={save.isPending} onClick={submit}>
              Guardar
            </Button>
          </div>
        )
      }
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Nombre">{(id) => <input id={id} className="input" value={form.fullName} onChange={set('fullName')} />}</Field>
        <Field label="Teléfono">{(id) => <input id={id} className="input" value={form.phone} onChange={set('phone')} />}</Field>
        <Field label="Correo">{(id) => <input id={id} type="email" className="input" value={form.email} onChange={set('email')} />}</Field>
        <Field label="Campaña">{(id) => <input id={id} className="input" value={form.campaign} onChange={set('campaign')} placeholder="Directo" />}</Field>
        <Field label="Motivo de consulta" hint="Solo categoría general: no registres diagnósticos.">
          {(id) => (
            <select id={id} className="input" value={form.inquiryReason} onChange={set('inquiryReason')}>
              <option value="">Sin especificar</option>
              {Object.entries(INQUIRY_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Responsable">
          {(id) => (
            <select id={id} className="input" value={form.assignedTo} onChange={set('assignedTo')}>
              <option value="">Sin asignar</option>
              {staff.data?.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.fullName}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Monto del tratamiento (CLP)" hint="Lo que el paciente aceptó o pagó. Se usa para el ROAS en Métricas.">
          {(id) => (
            <div className="relative">
              <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-sm text-stone-500">$</span>
              <input
                id={id}
                className="input pl-7 tabular-nums"
                inputMode="numeric"
                placeholder="Sin registrar"
                value={form.treatmentAmount}
                onChange={(e) => setForm((f) => ({ ...f, treatmentAmount: formatAmountInput(e.target.value) }))}
              />
            </div>
          )}
        </Field>
      </div>
      <div className="mt-4 border-t border-stone-100 pt-3">
        <Toggle
          checked={lead.doNotContact}
          disabled={save.isPending}
          onChange={(v) => save.mutate({ doNotContact: v })}
          label="No contactar (el paciente ejerció su derecho de oposición)"
        />
      </div>
    </Card>
  );
}

function InPersonConsentModal({ lead, open, onClose }: { lead: Lead; open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const policy = useQuery({ queryKey: ['policy'], queryFn: () => api<{ version: string; title: string }>('/public/privacy-policy'), enabled: open });
  const [rut, setRut] = useState('');
  const [signed, setSigned] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = isValidRut(rut);
  const m = useMutation({
    mutationFn: () => api(`/leads/${lead.id}/consent/in-person`, { body: { rut, policyVersion: policy.data?.version, confirmSigned: true } }),
    onSuccess: () => {
      invalidateLead(qc, lead.id);
      toast({ tone: 'success', title: 'Consentimiento presencial registrado' });
      setRut('');
      setSigned(false);
      onClose();
    },
    onError: (e) => setError(errorMessage(e)),
  });
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Registrar consentimiento presencial"
      size="sm"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancelar
          </Button>
          <Button disabled={!valid || !signed || !policy.data} loading={m.isPending} onClick={() => m.mutate()}>
            Registrar
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {error && <Alert tone="error">{error}</Alert>}
        <p className="text-sm text-stone-600">
          Úsalo solo cuando el paciente esté en la clínica y haya firmado la política de privacidad {policy.data && <strong>v{policy.data.version}</strong>}.
        </p>
        <Field label="RUT del paciente" error={rut && !valid ? 'RUT inválido' : null}>
          {(id) => <input id={id} className="input font-mono" autoComplete="off" value={rut} onChange={(e) => setRut(formatRutInput(e.target.value))} placeholder="12.345.678-5" />}
        </Field>
        <label className="flex items-start gap-2 text-sm text-stone-700">
          <input type="checkbox" className="mt-0.5 accent-brand-700" checked={signed} onChange={(e) => setSigned(e.target.checked)} />
          Confirmo que el paciente leyó y firmó la política de privacidad vigente.
        </label>
      </div>
    </Modal>
  );
}

function PrivacyCard({ lead }: { lead: Lead }) {
  const { can } = useAuth();
  const [revealed, setRevealed] = useState<string | null>(null);
  const [inPerson, setInPerson] = useState(false);
  const toast = useToast();
  const reveal = useMutation({
    mutationFn: () => api<{ rut: string }>(`/leads/${lead.id}/reveal-rut`, { method: 'POST' }),
    onSuccess: (r) => {
      setRevealed(r.rut);
      setTimeout(() => setRevealed(null), 30_000); // se oculta automáticamente
    },
    onError: (e) => toast({ tone: 'error', title: 'No se pudo mostrar el RUT', body: errorMessage(e) }),
  });

  return (
    <Card title={<span className="flex items-center gap-1.5"><ShieldCheck className="size-4 text-brand-700" /> Privacidad y consentimiento</span>}>
      <div className="space-y-3 text-sm">
        <div className="flex items-center justify-between gap-2">
          <span className="text-stone-500">Consentimiento</span>
          {lead.consentAt ? (
            <span className="flex items-center gap-1 font-medium text-emerald-700">
              <CircleCheck className="size-4" /> v{lead.consentVersion} · {fmtDateTime(lead.consentAt)}
            </span>
          ) : (
            <span className="text-amber-700">Pendiente</span>
          )}
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-stone-500">RUT</span>
          <span className="flex items-center gap-2 font-mono">
            {revealed ?? lead.rutHint ?? <span className="font-sans text-stone-400">No registrado</span>}
            {lead.hasRut && can('rut:reveal') && (
              <button
                type="button"
                onClick={() => (revealed ? setRevealed(null) : reveal.mutate())}
                className="rounded p-1 text-stone-500 hover:bg-stone-100"
                title={revealed ? 'Ocultar' : 'Mostrar RUT completo (queda registrado en auditoría)'}
                aria-label={revealed ? 'Ocultar RUT' : 'Mostrar RUT completo'}
              >
                {reveal.isPending ? <LoaderCircle className="size-4 animate-spin" /> : revealed ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
              </button>
            )}
          </span>
        </div>
        <p className="text-xs text-stone-500">El RUT se almacena cifrado (AES-256) y solo se recibe en el formulario seguro o de forma presencial, nunca por redes sociales.</p>
        {!lead.anonymizedAt && (
          <div className="flex flex-wrap gap-2 pt-1">
            {can('consent:send') && <ConsentLinkButton lead={lead} size="sm" />}
            {can('consent:record_in_person') && (
              <Button variant="secondary" size="sm" onClick={() => setInPerson(true)}>
                Registrar presencial
              </Button>
            )}
          </div>
        )}
      </div>
      <InPersonConsentModal lead={lead} open={inPerson} onClose={() => setInPerson(false)} />
    </Card>
  );
}

interface DentalinkOptions {
  dentists: Array<{ id: number; name: string; specialty: string | null }>;
  branches: Array<{ id: number; name: string }>;
  chairs: Array<{ id: number; name: string; branchId: number | null }>;
  mode: 'mock' | 'live';
  defaults: { branchId: number | null; chairId: number | null; duration: number };
}

function DentalinkCard({ lead }: { lead: Lead }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const opts = useQuery({ queryKey: ['dentalink-options'], queryFn: () => api<DentalinkOptions>('/dentalink/options'), enabled: open, staleTime: 5 * 60_000 });
  const [first, ...rest] = (lead.fullName ?? '').split(' ');
  const [form, setForm] = useState({ nombre: first ?? '', apellidos: rest.join(' '), fecha: todayChile(), horaInicio: '10:00', duracion: 30, idDentista: '', idSucursal: '', idSillon: '', comentario: '' });
  // Preselecciona valores por defecto solo si existen entre las opciones reales de Dentalink.
  useEffect(() => {
    const o = opts.data;
    if (!o) return;
    setForm((f) => {
      const branch = f.idSucursal || String(o.branches.find((b) => b.id === o.defaults.branchId)?.id ?? o.branches[0]?.id ?? '');
      const chairs = o.chairs.filter((c) => !c.branchId || String(c.branchId) === branch);
      const chair = f.idSillon || String(chairs.find((c) => c.id === o.defaults.chairId)?.id ?? chairs[0]?.id ?? '');
      return { ...f, duracion: f.duracion || o.defaults.duration, idSucursal: branch, idSillon: chair, idDentista: f.idDentista || String(o.dentists[0]?.id ?? '') };
    });
  }, [opts.data]);
  const [error, setError] = useState<string | null>(null);

  const sync = useMutation({
    mutationFn: () =>
      api<{ lead: Lead }>(`/leads/${lead.id}/dentalink`, {
        body: { ...form, duracion: Number(form.duracion), idDentista: Number(form.idDentista), idSucursal: Number(form.idSucursal), idSillon: Number(form.idSillon), comentario: form.comentario || undefined },
      }),
    onSuccess: (r) => {
      invalidateLead(qc, lead.id);
      if (r.lead.dentalink.status === 'sincronizado') {
        toast({ tone: 'success', title: 'Paciente y cita creados en Dentalink' });
        setOpen(false);
      } else if (r.lead.dentalink.status === 'pendiente') {
        toast({ tone: 'info', title: 'Dentalink no respondió', body: 'Se reintentará automáticamente.' });
        setOpen(false);
      } else {
        setError(r.lead.dentalink.error);
      }
    },
    onError: (e) => setError(errorMessage(e)),
  });
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const d = lead.dentalink;
  const ready = Boolean(lead.consentAt && lead.hasRut);

  return (
    <Card title={<span className="flex items-center gap-1.5"><CalendarCheck className="size-4 text-brand-700" /> Derivación a Dentalink</span>}>
      {d.status === 'sincronizado' ? (
        <div className="space-y-1 text-sm">
          <p className="flex items-center gap-1.5 font-medium text-emerald-700">
            <CircleCheck className="size-4" /> Cita creada en Dentalink
          </p>
          <p className="text-stone-600">Fecha: {fmtDateTime(lead.appointmentAt)}</p>
          <p className="text-xs text-stone-500">
            ID paciente {d.patientId} · ID cita {d.appointmentId} · {fmtDateTime(d.syncedAt)}
          </p>
        </div>
      ) : d.status === 'pendiente' ? (
        <Alert tone="info" icon={<RefreshCw className="size-4 animate-spin" />}>
          Sincronizando con Dentalink…{d.error && <span className="block text-xs">{d.error}</span>}
        </Alert>
      ) : (
        <div className="space-y-3 text-sm">
          {d.status === 'error' && (
            <Alert tone="error" icon={<TriangleAlert className="size-4" />}>
              {d.error}
            </Alert>
          )}
          {!ready ? (
            <p className="text-stone-600">Para derivar se requiere que el paciente acepte la política de privacidad y registre su RUT en el formulario seguro.</p>
          ) : (
            <>
              <p className="text-stone-600">Al confirmar la cita se crea el paciente y la cita en Dentalink, sin doble digitación.</p>
              <Button onClick={() => setOpen(true)} icon={<CalendarCheck className="size-4" />}>
                {d.status === 'error' ? 'Reintentar derivación' : 'Agendar en Dentalink'}
              </Button>
            </>
          )}
        </div>
      )}
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Agendar cita en Dentalink"
        size="lg"
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)}>
              Cancelar
            </Button>
            <Button loading={sync.isPending} disabled={!form.nombre || !form.apellidos || !form.idDentista || !form.idSucursal || !form.idSillon} onClick={() => sync.mutate()}>
              Crear paciente y cita
            </Button>
          </>
        }
      >
        {opts.isLoading ? (
          <Spinner className="py-8" label="Consultando Dentalink…" />
        ) : opts.error ? (
          <Alert tone="error">{errorMessage(opts.error)}</Alert>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            {error && (
              <div className="sm:col-span-2">
                <Alert tone="error">{error}</Alert>
              </div>
            )}
            {opts.data?.mode === 'mock' && (
              <div className="sm:col-span-2">
                <Alert tone="warning">Dentalink en modo simulado (desarrollo). Escribe «#fallar» en el comentario para probar los reintentos.</Alert>
              </div>
            )}
            <Field label="Nombres">{(id) => <input id={id} className="input" value={form.nombre} onChange={set('nombre')} />}</Field>
            <Field label="Apellidos">{(id) => <input id={id} className="input" value={form.apellidos} onChange={set('apellidos')} />}</Field>
            <Field label="Fecha">{(id) => <input id={id} type="date" className="input" min={todayChile()} value={form.fecha} onChange={set('fecha')} />}</Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Hora">{(id) => <input id={id} type="time" className="input" step={300} value={form.horaInicio} onChange={set('horaInicio')} />}</Field>
              <Field label="Duración (min)">{(id) => <input id={id} type="number" min={10} max={240} step={5} className="input" value={form.duracion} onChange={set('duracion')} />}</Field>
            </div>
            <Field label="Odontólogo(a)">
              {(id) => (
                <select id={id} className="input" value={form.idDentista} onChange={set('idDentista')}>
                  {opts.data?.dentists.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                      {d.specialty ? ` — ${d.specialty}` : ''}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field label="Sucursal">
              {(id) => (
                <select id={id} className="input" value={form.idSucursal} onChange={(e) => {
                    const branch = e.target.value;
                    const first = opts.data?.chairs.find((c) => !c.branchId || String(c.branchId) === branch);
                    setForm((f) => ({ ...f, idSucursal: branch, idSillon: String(first?.id ?? '') }));
                  }}>
                  {opts.data?.branches.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field label="Sillón">
              {(id) => (
                <select id={id} className="input" value={form.idSillon} onChange={set('idSillon')}>
                  {opts.data?.chairs
                    .filter((c) => !c.branchId || String(c.branchId) === form.idSucursal)
                    .map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                </select>
              )}
            </Field>
            <Field label="Comentario (opcional)" hint="Sin información clínica.">
              {(id) => <input id={id} className="input" maxLength={300} value={form.comentario} onChange={set('comentario')} />}
            </Field>
          </div>
        )}
      </Modal>
    </Card>
  );
}

function FollowupsCard({ leadId }: { leadId: string }) {
  const qc = useQueryClient();
  const { data } = useQuery({
    queryKey: ['followups', 'lead', leadId],
    queryFn: () => api<{ items: Followup[] }>('/followups', { query: { scope: 'all', leadId } }).then((r) => r.items),
  });
  const update = useMutation({
    mutationFn: (v: { id: string; status: Followup['status'] }) => api(`/followups/${v.id}`, { method: 'PATCH', body: { status: v.status } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['followups'] });
      void qc.invalidateQueries({ queryKey: ['timeline', leadId] });
    },
  });
  return (
    <Card title={<span className="flex items-center gap-1.5"><CalendarClock className="size-4 text-brand-700" /> Seguimientos</span>} actions={<FollowupButton leadId={leadId} size="sm" />}>
      {!data?.length ? (
        <p className="text-sm text-stone-500">Sin seguimientos programados.</p>
      ) : (
        <ul className="divide-y divide-stone-100">
          {data.map((f) => (
            <li key={f.id} className="flex items-start gap-3 py-2 text-sm">
              <div className="min-w-0 flex-1">
                <p className={cx('text-stone-900', f.status !== 'pendiente' && 'text-stone-400 line-through')}>{f.note}</p>
                <p className={cx('text-xs', f.overdue ? 'font-medium text-red-700' : 'text-stone-500')}>
                  {fmtDateTime(f.dueAt)} · {f.assignedToName ?? 'Sin asignar'}
                  {f.overdue && ' · Vencido'}
                </p>
              </div>
              {f.status === 'pendiente' && (
                <Button size="sm" variant="ghost" onClick={() => update.mutate({ id: f.id, status: 'completado' })}>
                  Completar
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function RightsCard({ lead }: { lead: Lead }) {
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const [reason, setReason] = useState('solicitud_titular');
  const anonymize = useMutation({
    mutationFn: () => api(`/privacy/leads/${lead.id}/anonymize`, { body: { reason, confirm: true } }),
    onSuccess: () => {
      toast({ tone: 'success', title: 'Datos personales eliminados (lead anonimizado)' });
      void qc.invalidateQueries({ queryKey: ['board'] });
      navigate('/leads');
    },
    onError: (e) => toast({ tone: 'error', title: 'No se pudo anonimizar', body: errorMessage(e) }),
  });
  return (
    <Card title="Derechos del titular (Ley 21.719)">
      <p className="mb-3 text-sm text-stone-600">Atiende solicitudes de acceso/portabilidad (exportación) y supresión (anonimización irreversible).</p>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          size="sm"
          icon={<Download className="size-4" />}
          onClick={() => download(`/privacy/leads/${lead.id}/export`, `datos-${lead.id}.json`).catch((e) => toast({ tone: 'error', title: 'Error al exportar', body: errorMessage(e) }))}
        >
          Exportar datos (JSON)
        </Button>
        <Button variant="danger" size="sm" icon={<Trash2 className="size-4" />} onClick={() => setConfirm(true)}>
          Anonimizar
        </Button>
      </div>
      <Modal
        open={confirm}
        onClose={() => setConfirm(false)}
        title="Anonimizar lead"
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirm(false)}>
              Cancelar
            </Button>
            <Button variant="danger" loading={anonymize.isPending} onClick={() => anonymize.mutate()}>
              Anonimizar definitivamente
            </Button>
          </>
        }
      >
        <div className="space-y-3 text-sm">
          <Alert tone="warning">Se eliminarán nombre, teléfono, correo, RUT y todas las conversaciones. Solo se conservan datos estadísticos (canal, campaña, estado). Esta acción no se puede deshacer.</Alert>
          <Field label="Motivo">
            {(id) => (
              <select id={id} className="input" value={reason} onChange={(e) => setReason(e.target.value)}>
                <option value="solicitud_titular">Solicitud del titular (supresión)</option>
                <option value="oposicion">Oposición al tratamiento</option>
                <option value="dato_erroneo">Registro erróneo</option>
                <option value="otro">Otro</option>
              </select>
            )}
          </Field>
        </div>
      </Modal>
    </Card>
  );
}

function TimelineEntry({ item }: { item: TimelineItem }) {
  const d = item.data as Record<string, string | boolean | null>;
  let icon: ReactNode;
  let content: ReactNode;
  switch (item.kind) {
    case 'status':
      icon = <History className="size-3.5" />;
      content = (
        <>
          <p className="text-sm text-stone-800">
            {d.from ? (
              <>
                {STATUS_LABEL[d.from as LeadStatus]} → <strong>{STATUS_LABEL[d.to as LeadStatus]}</strong>
              </>
            ) : (
              <>
                Lead creado como <strong>{STATUS_LABEL[d.to as LeadStatus]}</strong>
              </>
            )}
            {d.lostReason && <> · {LOST_REASON_LABEL[d.lostReason as LostReason]}</>}
          </p>
          <p className="text-xs text-stone-500">
            {d.automatic ? 'Automático' : (d.by ?? 'Sistema')}
            {d.note && <> · {d.note}</>}
          </p>
        </>
      );
      break;
    case 'message': {
      const dir = d.direction as string;
      icon = dir === 'system' ? <ShieldCheck className="size-3.5" /> : <ChannelIcon channel={d.channel as Channel} className="size-3.5" />;
      content = (
        <>
          <p className="text-xs text-stone-500">
            {dir === 'in' ? `Mensaje recibido por ${CHANNEL_LABEL[d.channel as Channel]}` : dir === 'out' ? `Respuesta de ${d.by ?? 'la clínica'}` : 'Aviso del sistema'}
          </p>
          <div className={cx('mt-0.5 rounded-lg px-2.5 py-1.5 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]', dir === 'in' ? 'bg-stone-100 text-stone-800' : dir === 'out' ? 'bg-brand-50 text-brand-900' : 'bg-amber-50 text-amber-900')}>
            {Boolean(item.data.media) && <MediaAttachment media={item.data.media as MessageMedia} />}
            {d.body as string}
          </div>
        </>
      );
      break;
    }
    case 'followup':
      icon = <CalendarClock className="size-3.5" />;
      content = (
        <p className="text-sm text-stone-800">
          Seguimiento programado para {fmtDateTime(d.dueAt as string)}: {d.note as string} <span className="text-xs text-stone-500">({d.status as string})</span>
        </p>
      );
      break;
    case 'consent':
      icon = <ShieldCheck className="size-3.5" />;
      content = (
        <p className="text-sm text-emerald-800">
          Aceptó la política de privacidad v{d.policyVersion as string} ({d.medium === 'presencial' ? 'presencial' : 'formulario seguro'})
        </p>
      );
      break;
  }
  return (
    <li className="relative flex gap-3 pb-4">
      <span className="absolute top-6 bottom-0 left-3 w-px bg-stone-200" aria-hidden />
      <span className="relative z-10 flex size-6 shrink-0 items-center justify-center rounded-full bg-white text-stone-500 ring-1 ring-stone-200">{icon}</span>
      <div className="min-w-0 flex-1">
        {content}
        <p className="mt-0.5 text-[11px] text-stone-400">{fmtDateTime(item.at)}</p>
      </div>
    </li>
  );
}

export function LeadDetailPage() {
  const { id } = useParams();
  const { can } = useAuth();
  const { data: lead, isLoading, error } = useLead(id);
  const timeline = useTimeline(id);

  if (isLoading) return <Spinner className="py-20" />;
  if (error || !lead) {
    return (
      <div className="p-6">
        <EmptyState title="Lead no encontrado">
          <Link to="/leads" className="text-brand-700 hover:underline">
            Volver a leads
          </Link>
        </EmptyState>
      </div>
    );
  }

  const readOnly = !can('leads:write');
  const responseMin = lead.firstInboundAt && lead.firstResponseAt ? (new Date(lead.firstResponseAt).getTime() - new Date(lead.firstInboundAt).getTime()) / 60_000 : null;

  return (
    <div className="mx-auto max-w-7xl p-4 sm:p-6">
      <Link to={can('leads:read') ? '/leads' : '/leads'} className="mb-3 inline-flex items-center gap-1 text-sm text-stone-500 hover:text-stone-800">
        <ArrowLeft className="size-4" /> Leads
      </Link>
      <div className="mb-5 flex flex-wrap items-center gap-4">
        <Avatar name={lead.fullName} size="lg" />
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-xl font-semibold text-stone-900">{lead.fullName ?? 'Sin nombre'}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-stone-500">
            <ChannelBadge channel={lead.channel} />
            <StatusBadge status={lead.status} />
            {lead.campaign && <span>Campaña: {lead.campaign}</span>}
            <span>· Creado {fmtDateTime(lead.createdAt)}</span>
            {responseMin !== null && <span>· 1ª respuesta en {minutesLabel(responseMin)}</span>}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {can('inbox:read') && (
            <Link to={`/bandeja`} className="inline-flex items-center gap-1.5 rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm font-medium text-stone-800 hover:bg-stone-50">
              <MessageSquare className="size-4" /> Bandeja
            </Link>
          )}
          {!readOnly && <StatusSelect lead={lead} />}
        </div>
      </div>

      {lead.status === 'perdido' && lead.lostReason && (
        <div className="mb-4">
          <Alert tone="info">
            Marcado como perdido: <strong>{LOST_REASON_LABEL[lead.lostReason]}</strong>
            {lead.lostNote && <> — {lead.lostNote}</>}
          </Alert>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-5">
        <div className="space-y-4 lg:col-span-3">
          <ContactCard lead={lead} readOnly={readOnly} />
          {!readOnly && <PrivacyCard lead={lead} />}
          {can('dentalink:sync') && <DentalinkCard lead={lead} />}
          {can('followups:manage') && <FollowupsCard leadId={lead.id} />}
          {can('privacy:manage') && <RightsCard lead={lead} />}
        </div>
        <div className="lg:col-span-2">
          <Card title={<span className="flex items-center gap-1.5"><History className="size-4 text-brand-700" /> Historial</span>} bodyClassName="p-4">
            {timeline.isLoading ? (
              <Spinner />
            ) : !timeline.data?.length ? (
              <p className="text-sm text-stone-500">Sin actividad.</p>
            ) : (
              <ol className="scroll-thin max-h-[70vh] overflow-y-auto pr-1">
                {timeline.data.map((t) => (
                  <TimelineEntry key={`${t.kind}-${t.id}`} item={t} />
                ))}
              </ol>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}
