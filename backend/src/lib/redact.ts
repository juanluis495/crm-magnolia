import { findRuts } from './rut.js';

export const RUT_PLACEHOLDER = '[RUT oculto por privacidad]';

/**
 * Minimización de datos (Ley 19.628 / 21.719 y políticas de Meta): si un
 * paciente escribe su RUT por WhatsApp/Instagram/Facebook, el valor NO se
 * almacena. Se reemplaza antes de persistir el mensaje.
 */
export function redactText(text: string): { text: string; redacted: boolean } {
  const ruts = findRuts(text);
  if (!ruts.length) return { text, redacted: false };
  let out = text;
  // Reemplazar de atrás hacia adelante para no invalidar índices.
  for (const r of [...ruts].sort((a, b) => b.index - a.index)) {
    out = out.slice(0, r.index) + RUT_PLACEHOLDER + out.slice(r.index + r.match.length);
  }
  return { text: out, redacted: true };
}

/** Aplica redactText a todos los strings de un objeto JSON (payloads de webhooks). */
export function redactDeep<T>(value: T): { value: T; redacted: boolean } {
  let redacted = false;
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      const r = redactText(v);
      if (r.redacted) redacted = true;
      return r.text;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v)) out[k] = walk(val);
      return out;
    }
    return v;
  };
  return { value: walk(value) as T, redacted };
}

/**
 * Detecta si un mensaje saliente por redes de Meta está solicitando el RUT,
 * lo que está prohibido por la política de la clínica y por Meta.
 */
const RUT_REQUEST = [
  /\b(env[ií]a(me|nos)?|manda(me|nos)?|ind[ií]ca(me|nos)?|dame|danos|p[aá]sa(me|nos)|comp[aá]rte(me|nos)|escr[ií]be(me|nos)|facil[ií]ta(me|nos)|necesit(o|amos)|requer(imos|imiento)|reg[aá]la(me|nos)|confirma(me|nos)?)\b[^.!?\n]{0,40}\brut\b/i,
  /\b(cu[aá]l|cual) es (tu|su) rut\b/i,
  /\btu rut\s*\?/i,
  /\bsu rut\s*\?/i,
];

export function requestsRut(text: string): boolean {
  return RUT_REQUEST.some((re) => re.test(text));
}
