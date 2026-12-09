import { z } from 'zod';
import { badRequest } from './errors.js';

/** Zona horaria de la clínica: los filtros por día se interpretan en hora de Chile. */
export const CLINIC_TZ = 'America/Santiago';

/** Día calendario "AAAA-MM-DD" que existe (rechaza, por ejemplo, 2026-02-30). */
export const isoDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida (formato AAAA-MM-DD).')
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, 'Fecha inválida.');

/** Filtro opcional "desde / hasta" para listados (ambos días incluidos). */
export const dayRangeQuery = { from: isoDay.optional(), to: isoDay.optional() };

export function assertDayRange(from?: string, to?: string): void {
  if (from && to && from > to) throw badRequest('La fecha "desde" debe ser anterior o igual a "hasta".');
}

/**
 * Condiciones SQL para filtrar una columna timestamptz por días de Chile, con ambos extremos incluidos.
 * Usa comparaciones directas sobre la columna para que PostgreSQL pueda aprovechar sus índices.
 */
export function dayRangeConditions(
  column: string,
  range: { from?: string; to?: string },
  param: (v: unknown) => string,
): string[] {
  const out: string[] = [];
  if (range.from) out.push(`${column} >= (${param(range.from)}::date)::timestamp AT TIME ZONE '${CLINIC_TZ}'`);
  if (range.to) out.push(`${column} < (${param(range.to)}::date + 1)::timestamp AT TIME ZONE '${CLINIC_TZ}'`);
  return out;
}
