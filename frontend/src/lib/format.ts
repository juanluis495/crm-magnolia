import type { Channel, InquiryReason, LeadStatus, LostReason, Role } from './types';

export const CHANNEL_LABEL: Record<Channel, string> = {
  whatsapp: 'WhatsApp',
  instagram: 'Instagram',
  facebook: 'Facebook',
  web: 'Sitio web',
};

export const STATUS_LABEL: Record<LeadStatus, string> = {
  nuevo: 'Nuevo',
  contactado: 'Contactado',
  cita_agendada: 'Cita agendada',
  perdido: 'Perdido',
};

export const STATUS_ORDER: LeadStatus[] = ['nuevo', 'contactado', 'cita_agendada', 'perdido'];

export const LOST_REASON_LABEL: Record<LostReason, string> = {
  precio: 'Precio',
  no_responde: 'No responde',
  eligio_otra_clinica: 'Eligió otra clínica',
  fuera_de_cobertura: 'Fuera de cobertura / ubicación',
  no_interesado: 'No está interesado',
  otro: 'Otro',
};

export const INQUIRY_LABEL: Record<InquiryReason, string> = {
  ortodoncia: 'Ortodoncia',
  evaluacion: 'Evaluación general',
  limpieza: 'Limpieza',
  estetica: 'Estética',
  implantes: 'Implantes',
  urgencia: 'Urgencia',
  otro: 'Otro',
};

export const ROLE_LABEL: Record<Role, string> = {
  admin: 'Administrador',
  recepcionista: 'Recepcionista',
  odontologo: 'Odontólogo',
};

const TZ = 'America/Santiago';
const dtf = new Intl.DateTimeFormat('es-CL', { timeZone: TZ, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const df = new Intl.DateTimeFormat('es-CL', { timeZone: TZ, day: '2-digit', month: 'short', year: 'numeric' });
const tf = new Intl.DateTimeFormat('es-CL', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: TZ });

export const fmtDateTime = (d: string | Date | null | undefined) => (d ? dtf.format(new Date(d)) : '—');
export const fmtDate = (d: string | Date | null | undefined) => (d ? df.format(new Date(d)) : '—');
export const fmtTime = (d: string | Date) => tf.format(new Date(d));
export const todayChile = () => dayKey.format(new Date());
export const chileDay = (d: string | Date) => dayKey.format(new Date(d));

const clp = new Intl.NumberFormat('es-CL', { style: 'currency', currency: 'CLP', maximumFractionDigits: 0 });
/** Pesos chilenos: 1250000 → "$1.250.000". */
export const fmtCLP = (n: number | null | undefined) => (n === null || n === undefined ? '—' : clp.format(n));
/** Para inputs de monto: deja solo dígitos y muestra separador de miles ("1250000" → "1.250.000"). */
export const formatAmountInput = (v: string) => {
  const digits = v.replace(/\D/g, '').replace(/^0+(?=\d)/, '').slice(0, 10);
  return digits ? Number(digits).toLocaleString('es-CL') : '';
};
export const parseAmountInput = (v: string): number | null => {
  const digits = v.replace(/\D/g, '');
  return digits ? Number(digits) : null;
};
/** ROAS como multiplicador: 2.5 → "2,5x". */
export const fmtRoas = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `${n.toLocaleString('es-CL', { maximumFractionDigits: 2 })}x`);

const monthFmt = new Intl.DateTimeFormat('es-CL', { month: 'long', year: 'numeric', timeZone: 'UTC' });
/** "2026-11" → "noviembre de 2026". */
export const fmtMonth = (ym: string) => monthFmt.format(new Date(`${ym}-15T12:00:00Z`));

export function addDays(isoDay: string, days: number): string {
  const d = new Date(`${isoDay}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const rtf = new Intl.RelativeTimeFormat('es-CL', { numeric: 'auto', style: 'short' });
export function timeAgo(d: string | Date | null | undefined): string {
  if (!d) return '';
  const diff = (new Date(d).getTime() - Date.now()) / 1000;
  const abs = Math.abs(diff);
  if (abs < 60) return 'ahora';
  if (abs < 3600) return rtf.format(Math.round(diff / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(diff / 3600), 'hour');
  if (abs < 86400 * 7) return rtf.format(Math.round(diff / 86400), 'day');
  return fmtDate(d);
}

export function minutesLabel(min: number | null | undefined): string {
  if (min === null || min === undefined) return '—';
  if (min < 60) return `${Math.round(min)} min`;
  const h = min / 60;
  if (h < 24) return `${h.toFixed(1).replace('.', ',')} h`;
  return `${(h / 24).toFixed(1).replace('.', ',')} días`;
}

export function initials(name: string | null | undefined): string {
  if (!name) return '?';
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join('');
}

// ---- RUT (validación en el navegador; el servidor vuelve a validar) ----
export function cleanRut(v: string): string {
  return v.replace(/[^0-9kK]/g, '').toUpperCase();
}

export function isValidRut(v: string): boolean {
  const c = cleanRut(v);
  if (c.length < 8 || c.length > 9) return false;
  const body = c.slice(0, -1);
  const dv = c.slice(-1);
  if (!/^\d+$/.test(body)) return false;
  let sum = 0;
  let mul = 2;
  for (let i = body.length - 1; i >= 0; i--) {
    sum += Number(body[i]) * mul;
    mul = mul === 7 ? 2 : mul + 1;
  }
  const res = 11 - (sum % 11);
  const expected = res === 11 ? '0' : res === 10 ? 'K' : String(res);
  return expected === dv;
}

export function formatRutInput(v: string): string {
  const c = cleanRut(v).slice(0, 9);
  if (c.length < 2) return c;
  const body = c.slice(0, -1);
  const parts: string[] = [];
  for (let i = body.length; i > 0; i -= 3) parts.unshift(body.slice(Math.max(0, i - 3), i));
  return `${parts.join('.')}-${c.slice(-1)}`;
}
