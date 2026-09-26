import argon2 from 'argon2';
import { randomInt } from 'node:crypto';

/** Parámetros Argon2id según recomendación OWASP (m=19 MiB, t=2, p=1 como mínimo). */
const OPTIONS = { type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, OPTIONS);
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

/** Hash de relleno para igualar tiempos cuando el usuario no existe (evita enumeración). */
let dummyHash: Promise<string> | null = null;
export function getDummyHash(): Promise<string> {
  dummyHash ??= hashPassword('dummy-password-for-timing-equalization');
  return dummyHash;
}

const COMMON = new Set([
  'password', 'contraseña', 'contrasena', '123456789012', 'qwertyuiop', 'magnolia', 'odontologia',
  'dentalink', 'administrador', 'admin', 'clinica', 'bienvenido', 'passw0rd', 'iloveyou',
]);

export function passwordPolicyErrors(password: string, context: { email?: string; name?: string } = {}): string[] {
  const errors: string[] = [];
  if (password.length < 12) errors.push('Debe tener al menos 12 caracteres.');
  if (password.length > 128) errors.push('Debe tener como máximo 128 caracteres.');
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(password)).length;
  if (password.length < 16 && classes < 3)
    errors.push('Debe combinar al menos 3 de: minúsculas, mayúsculas, números y símbolos (o tener 16+ caracteres).');
  const lower = password.toLowerCase();
  for (const word of COMMON) {
    if (lower.includes(word)) {
      errors.push('No debe contener palabras comunes o relacionadas con la clínica.');
      break;
    }
  }
  const local = context.email?.split('@')[0]?.toLowerCase();
  if (local && local.length >= 4 && lower.includes(local)) errors.push('No debe contener tu correo.');
  if (/(.)\1{3,}/.test(password)) errors.push('No debe repetir el mismo carácter 4 o más veces seguidas.');
  return errors;
}

/** Contraseña temporal robusta (se muestra una sola vez al administrador). */
export function generateTemporaryPassword(length = 16): string {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnopqrstuvwxyz', '23456789', '!@#$%*-_+?'];
  const all = sets.join('');
  const chars = sets.map((s) => s[randomInt(s.length)]);
  while (chars.length < length) chars.push(all[randomInt(all.length)]);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}
