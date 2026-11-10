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
 * Política para mensajes escritos por WhatsApp/Instagram/Facebook: NO se menciona el RUT.
 * Enumerar las formas de pedirlo es frágil ("¿me puedes enviar tu RUT?", "mándame tu rut
 * porfa", "no olvides pasarme tu RUT"...), así que se bloquea toda oración que lo mencione,
 * salvo las advertencias al paciente ("no compartas tu RUT por este chat"). Una pregunta
 * nunca cuenta como advertencia ("¿no me pasas tu RUT?"). Para obtener el RUT se usa el
 * botón «Enviar formulario seguro», cuyo mensaje estándar no pasa por esta regla.
 */
const RUT_MENTION = /\br\.?\s?u\.?\s?t\.?(?![\p{L}\p{N}])|\brol\s+[uú]nico\b|\bn[uú]mero\s+de\s+(c[eé]dula|carnet)\b/iu;
/** RUN solo en mayúsculas: "run" en minúsculas es una palabra común en inglés. */
const RUN_MENTION = /\bR\.?U\.?N\b/u;
/** Negación seguida directamente (a lo más con pronombres) de un verbo de entregar/pedir. */
const WARNING =
  /(?<![\p{L}\p{N}])(no|nunca|jam[aá]s)\s+((te|me|nos|les?|lo|la|se)\s+){0,2}(compart|env[ií]|mand|escrib|pas|entreg|ped|solicit|dej|public|pong)\p{L}*/iu;

export function requestsRut(text: string): boolean {
  // Fin de oración: puntuación seguida de espacio (así "R.U.T." no se parte en pedazos) o salto de línea.
  for (const raw of text.split(/(?<=[.!?])\s+|\n+/)) {
    const sentence = raw.trim();
    const mention = RUT_MENTION.exec(sentence) ?? RUN_MENTION.exec(sentence);
    if (!mention) continue;
    const question = /[?¿]/.test(sentence);
    const warning = WARNING.exec(sentence);
    if (!question && warning && warning.index < mention.index) continue;
    return true;
  }
  return false;
}
