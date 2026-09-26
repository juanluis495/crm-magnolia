/**
 * Utilidades de RUT chileno (validación módulo 11, formato y enmascarado).
 */

export function cleanRut(input: string): string {
  return input.replace(/[^0-9kK]/g, '').toUpperCase();
}

export function computeDv(body: string): string {
  let sum = 0;
  let mul = 2;
  for (let i = body.length - 1; i >= 0; i--) {
    sum += Number(body[i]) * mul;
    mul = mul === 7 ? 2 : mul + 1;
  }
  const res = 11 - (sum % 11);
  if (res === 11) return '0';
  if (res === 10) return 'K';
  return String(res);
}

export function isValidRut(input: string): boolean {
  const clean = cleanRut(input);
  if (clean.length < 2 || clean.length > 9) return false;
  const body = clean.slice(0, -1);
  const dv = clean.slice(-1);
  if (!/^\d+$/.test(body)) return false;
  const n = Number(body);
  if (n < 1_000_000 || n > 99_999_999) return false;
  return computeDv(body) === dv;
}

/** Forma canónica para almacenar e indexar: "12345678-5". */
export function normalizeRut(input: string): string {
  const clean = cleanRut(input);
  return `${clean.slice(0, -1)}-${clean.slice(-1)}`;
}

function group3(s: string): string {
  const parts: string[] = [];
  for (let i = s.length; i > 0; i -= 3) parts.unshift(s.slice(Math.max(0, i - 3), i));
  return parts.join('.');
}

/** Formato de presentación: "12.345.678-5". */
export function formatRut(input: string): string {
  const clean = cleanRut(input);
  return `${group3(clean.slice(0, -1))}-${clean.slice(-1)}`;
}

/** Pista no reversible para mostrar a roles sin permiso de ver el RUT: "••.•••.678-5". */
export function rutHint(input: string): string {
  const clean = cleanRut(input);
  const body = clean.slice(0, -1);
  const masked = '•'.repeat(body.length - 3) + body.slice(-3);
  return `${group3(masked)}-${clean.slice(-1)}`;
}

/**
 * Detecta RUT escritos con guion (con o sin puntos) dentro de un texto libre.
 * Se exige el guion para no confundir números de teléfono con RUT.
 */
const RUT_IN_TEXT = /(?<![\d.])(\d{1,2}(?:\.\d{3}){2}|\d{7,8})\s?-\s?([\dkK])(?![\dA-Za-z])/g;

export function findRuts(text: string): Array<{ match: string; index: number }> {
  const found: Array<{ match: string; index: number }> = [];
  for (const m of text.matchAll(RUT_IN_TEXT)) {
    if (isValidRut(`${m[1]}${m[2]}`)) found.push({ match: m[0], index: m.index ?? 0 });
  }
  return found;
}
