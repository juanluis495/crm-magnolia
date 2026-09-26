/**
 * Normaliza teléfonos a E.164. Por defecto asume Chile (+56) para números
 * locales. Devuelve null si el valor no parece un teléfono válido.
 */
export function normalizePhone(input: string | null | undefined): string | null {
  if (!input) return null;
  const trimmed = input.trim();
  const hasPlus = trimmed.startsWith('+');
  let digits = trimmed.replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('00')) digits = digits.slice(2);

  if (!hasPlus) {
    // Formatos chilenos locales: 9XXXXXXXX (móvil), 2XXXXXXXX (fijo Santiago), 8 dígitos antiguos.
    if (digits.length === 9 && /^[2-9]/.test(digits)) digits = `56${digits}`;
    else if (digits.length === 8) digits = `569${digits}`;
  }
  if (digits.length < 8 || digits.length > 15) return null;
  return `+${digits}`;
}

/** Enmascara un teléfono para logs o vistas de menor privilegio: +569••••5678 */
export function maskPhone(phone: string | null): string | null {
  if (!phone) return null;
  if (phone.length <= 8) return phone.replace(/\d(?=\d{2})/g, '•');
  return phone.slice(0, 4) + '•'.repeat(phone.length - 8) + phone.slice(-4);
}
