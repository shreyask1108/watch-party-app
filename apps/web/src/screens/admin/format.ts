import type { DateRange } from '../../api/metrics';

/** The API's ranges are Asia/Kolkata calendar days, inclusive (004 §8.2). */
export const MAX_RANGE_DAYS = 90;

export function kolkataToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Days covered by an inclusive range: the same day is 1. */
export function rangeDays({ from, to }: DateRange): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}

/** The last 7 days, today included. */
export function defaultRange(now: Date = new Date()): DateRange {
  const to = kolkataToday(now);
  return { from: addDays(to, -6), to };
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Why a range can't be asked for, or null. The server checks again (422 INVALID_RANGE). */
export function rangeError(r: DateRange): string | null {
  if (!ISO_DATE.test(r.from) || !ISO_DATE.test(r.to) || Number.isNaN(rangeDays(r))) return 'Pick a start and end date.';
  const days = rangeDays(r);
  if (days < 1) return 'The start date must be on or before the end date.';
  if (days > MAX_RANGE_DAYS) return `Pick at most ${MAX_RANGE_DAYS} days.`;
  return null;
}

export function count(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  return n.toLocaleString('en-IN');
}

/** A 0–1 fraction as a percentage, one decimal at most: 0.75 → "75%", 0.075 → "7.5%". */
export function pct(fraction: number | null | undefined): string {
  if (fraction === null || fraction === undefined) return '—';
  return `${String(Number((fraction * 100).toFixed(1)))}%`;
}

export function decimal(n: number | null | undefined, digits = 1): string {
  return n === null || n === undefined ? '—' : n.toFixed(digits);
}
