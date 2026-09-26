import { badRequest } from './errors.js';

/**
 * Cursores opacos para paginación keyset: (fecha, id). A diferencia de OFFSET,
 * el costo de cada página es constante aunque la tabla tenga millones de filas.
 *
 * La fecha viaja con la precisión completa de PostgreSQL (microsegundos). Si pasara
 * por un Date de JavaScript se truncaría a milisegundos y la comparación
 * (fecha, id) < (cursor) saltaría filas creadas dentro del mismo milisegundo.
 */
export interface Cursor {
  t: string;
  id: string;
}

/** Expresión SQL que entrega la marca de tiempo exacta, en UTC, para usarla en un cursor. */
export function cursorTimeSql(column: string): string {
  return `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

/** `t` debe venir de cursorTimeSql() (texto exacto); un Date se acepta pero pierde los microsegundos. */
export function encodeCursor(t: Date | string, id: string | number): string {
  const time = typeof t === 'string' ? t : t.toISOString();
  return Buffer.from(JSON.stringify({ t: time, id: String(id) })).toString('base64url');
}

export function decodeCursor(raw: string | undefined): Cursor | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Cursor;
    if (typeof c.t !== 'string' || typeof c.id !== 'string' || !CURSOR_TIME.test(c.t) || Number.isNaN(Date.parse(c.t)) || c.id.length > 64) {
      throw new Error();
    }
    return c;
  } catch {
    throw badRequest('Cursor de paginación inválido.', 'INVALID_CURSOR');
  }
}
