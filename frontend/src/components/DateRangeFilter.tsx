import { CalendarDays, X } from 'lucide-react';
import { todayChile } from '../lib/format';
import { cx } from './ui';

/** Rango de días "AAAA-MM-DD" (hora de Chile). Cadena vacía = sin límite por ese lado. */
export interface DayRange {
  from: string;
  to: string;
}
export const EMPTY_RANGE: DayRange = { from: '', to: '' };

/**
 * Filtro "desde / hasta" por día. Si se invierten las fechas, la otra se ajusta
 * para que el rango siempre sea válido (el servidor rechaza desde > hasta).
 */
export function DateRangeFilter({
  value,
  onChange,
  what,
  compact = false,
  className,
}: {
  value: DayRange;
  onChange: (r: DayRange) => void;
  /** Qué fecha se filtra, para lectores de pantalla y la ayuda emergente (ej. "fecha de ingreso"). */
  what: string;
  /** Versión angosta para paneles laterales. */
  compact?: boolean;
  className?: string;
}) {
  const today = todayChile();
  const setFrom = (from: string) => onChange({ from, to: from && value.to && from > value.to ? from : value.to });
  const setTo = (to: string) => onChange({ from: to && value.from && to < value.from ? to : value.from, to });
  const inputCls = cx('input min-w-0 py-1.5', compact ? 'flex-1 px-2 text-xs' : 'w-auto');

  return (
    <div className={cx('flex items-center gap-1.5', className)} role="group" aria-label={`Filtrar por ${what}`}>
      <CalendarDays className="size-4 shrink-0 text-stone-400" aria-hidden />
      <input
        type="date"
        className={inputCls}
        value={value.from}
        max={value.to || today}
        onChange={(e) => setFrom(e.target.value)}
        aria-label={`Desde (${what})`}
        title={`Desde: ${what}`}
      />
      <span className="text-stone-400" aria-hidden>
        –
      </span>
      <input
        type="date"
        className={inputCls}
        value={value.to}
        min={value.from || undefined}
        max={today}
        onChange={(e) => setTo(e.target.value)}
        aria-label={`Hasta (${what})`}
        title={`Hasta: ${what}`}
      />
      {(value.from || value.to) && (
        <button
          type="button"
          onClick={() => onChange(EMPTY_RANGE)}
          className="shrink-0 rounded-md p-1 text-stone-400 hover:bg-stone-100 hover:text-stone-700"
          aria-label="Quitar filtro de fecha"
          title="Quitar filtro de fecha"
        >
          <X className="size-4" />
        </button>
      )}
    </div>
  );
}
