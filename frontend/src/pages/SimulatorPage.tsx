import { useMutation } from '@tanstack/react-query';
import { FlaskConical, Send } from 'lucide-react';
import { useState } from 'react';
import { useToast } from '../components/toast';
import { Alert, Button, Card, Field, PageHeader } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { INQUIRY_LABEL } from '../lib/format';

type Kind = 'message' | 'lead_ad' | 'web_form';
const PRESETS = [
  { label: 'WhatsApp desde anuncio', kind: 'message', channel: 'whatsapp', name: 'Camila Araya', phone: '+56987651234', text: 'Hola! Vi el anuncio de brackets, ¿cuánto cuesta?', campaign: 'Brackets Septiembre' },
  { label: 'Instagram DM', kind: 'message', channel: 'instagram', name: 'Martina Soto', phone: '', text: '¿Hacen ortodoncia invisible?', campaign: '' },
  { label: 'Paciente envía una foto por WhatsApp', kind: 'message', channel: 'whatsapp', name: 'Sofía Navarro', phone: '+56922334455', text: 'Así tengo los dientes, ¿me pueden orientar?', campaign: '', withImage: true },
  { label: 'Paciente envía su RUT por WhatsApp', kind: 'message', channel: 'whatsapp', name: 'Diego Tapia', phone: '+56911223344', text: 'Para agendar, mi rut es 12.345.678-5', campaign: '' },
  { label: 'Lead Ad de Facebook', kind: 'lead_ad', channel: 'facebook', name: 'Ignacio Paredes', phone: '+56955443322', text: '', campaign: 'Evaluación gratis Octubre' },
  { label: 'Formulario del sitio web', kind: 'web_form', channel: 'web', name: 'Florencia Muñoz', phone: '', text: 'Quisiera agendar una limpieza', campaign: 'google-limpieza' },
] as const;

export function SimulatorPage() {
  const toast = useToast();
  const [form, setForm] = useState({ kind: 'message' as Kind, channel: 'whatsapp', name: '', phone: '', email: '', text: '', campaign: '', inquiryReason: '', withImage: false });
  const m = useMutation({
    mutationFn: () =>
      api('/dev/simulate', {
        body: {
          ...form,
          phone: form.phone || undefined,
          email: form.email || undefined,
          campaign: form.campaign || undefined,
          inquiryReason: form.inquiryReason || undefined,
        },
      }),
    onSuccess: () => toast({ tone: 'success', title: 'Mensaje simulado recibido', body: 'Revisa la bandeja: debería aparecer en tiempo real.' }),
    onError: (e) => toast({ tone: 'error', title: 'Error', body: errorMessage(e) }),
  });
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const channels = form.kind === 'message' ? ['whatsapp', 'instagram', 'facebook'] : form.kind === 'lead_ad' ? ['instagram', 'facebook'] : ['web'];

  return (
    <div className="mx-auto max-w-4xl p-4 sm:p-6">
      <PageHeader title="Simulador de canales" description="Solo desarrollo: genera eventos con el mismo formato de los webhooks de Meta y del sitio web." />
      <div className="mb-4">
        <Alert tone="warning" icon={<FlaskConical className="size-4" />}>
          Deshabilitado automáticamente en producción. Los eventos pasan por el mismo procesamiento real (deduplicación, redacción de RUT, etiquetado de campaña).
        </Alert>
      </div>
      <div className="grid gap-4 md:grid-cols-3">
        <Card title="Escenarios">
          <ul className="space-y-1">
            {PRESETS.map((p) => (
              <li key={p.label}>
                <button
                  type="button"
                  className="w-full rounded-lg px-2 py-1.5 text-left text-sm text-stone-700 hover:bg-brand-50 hover:text-brand-800"
                  onClick={() => setForm({ kind: p.kind, channel: p.channel, name: p.name, phone: p.phone, email: p.kind === 'web_form' ? 'florencia@example.com' : '', text: p.text, campaign: p.campaign, inquiryReason: '', withImage: 'withImage' in p && p.withImage === true })}
                >
                  {p.label}
                </button>
              </li>
            ))}
          </ul>
        </Card>
        <Card title="Evento" className="md:col-span-2">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Tipo">
              {(id) => (
                <select
                  id={id}
                  className="input"
                  value={form.kind}
                  onChange={(e) => {
                    const kind = e.target.value as Kind;
                    setForm((f) => ({ ...f, kind, channel: kind === 'web_form' ? 'web' : kind === 'lead_ad' ? 'instagram' : 'whatsapp' }));
                  }}
                >
                  <option value="message">Mensaje (chat)</option>
                  <option value="lead_ad">Formulario Lead Ads</option>
                  <option value="web_form">Formulario web</option>
                </select>
              )}
            </Field>
            <Field label="Canal">
              {(id) => (
                <select id={id} className="input" value={form.channel} onChange={set('channel')}>
                  {channels.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field label="Nombre">{(id) => <input id={id} className="input" value={form.name} onChange={set('name')} />}</Field>
            <Field label="Teléfono">{(id) => <input id={id} className="input" value={form.phone} onChange={set('phone')} placeholder="+569…" />}</Field>
            <Field label="Correo">{(id) => <input id={id} className="input" value={form.email} onChange={set('email')} />}</Field>
            <Field label="Campaña / anuncio">{(id) => <input id={id} className="input" value={form.campaign} onChange={set('campaign')} />}</Field>
            <div className="sm:col-span-2">
              <Field label="Texto">{(id) => <textarea id={id} className="input" rows={3} value={form.text} onChange={set('text')} />}</Field>
            </div>
            <Field label="Motivo (formularios)">
              {(id) => (
                <select id={id} className="input" value={form.inquiryReason} onChange={set('inquiryReason')}>
                  <option value="">—</option>
                  {Object.entries(INQUIRY_LABEL).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          </div>
          {form.kind === 'message' && form.channel === 'whatsapp' && (
            <label className="mt-3 flex items-center gap-2 text-sm text-stone-700">
              <input type="checkbox" className="accent-brand-700" checked={form.withImage} onChange={(e) => setForm((f) => ({ ...f, withImage: e.target.checked }))} />
              Adjuntar una foto de ejemplo (prueba la descarga, verificación y cifrado de adjuntos)
            </label>
          )}
          <div className="mt-4 flex justify-end">
            <Button icon={<Send className="size-4" />} loading={m.isPending} disabled={!form.name} onClick={() => m.mutate()}>
              Simular entrada
            </Button>
          </div>
        </Card>
      </div>
    </div>
  );
}
