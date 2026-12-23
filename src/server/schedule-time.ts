import type { Repeat } from '../shared/api.ts';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

const formatters = new Map<string, Intl.DateTimeFormat>();

interface LocalTime {
  year: number;
  /** 1 is January. */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export function localTime(at: number, timeZone: string): LocalTime {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(at).map((part) => [part.type, Number(part.value)]));
  return parts as unknown as LocalTime;
}

/** How far the local clock is ahead of UTC. */
function offsetAt(at: number, timeZone: string): number {
  const { year, month, day, hour, minute, second } = localTime(at, timeZone);
  return Date.UTC(year, month - 1, day, hour, minute, second) - Math.floor(at / 1000) * 1000;
}

/**
 * The moment when the local clock shows the given time. A time skipped in spring moves forward by the skipped hour,
 * and of a time that comes twice in autumn the first one counts.
 */
export function fromLocalTime(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number {
  const asUtc = Date.UTC(year, month - 1, day, hour, minute);
  const before = offsetAt(asUtc - DAY_MS, timeZone);
  const after = offsetAt(asUtc + DAY_MS, timeZone);
  for (const offset of [Math.max(before, after), Math.min(before, after)]) {
    if (offsetAt(asUtc - offset, timeZone) === offset) return asUtc - offset;
  }
  return asUtc - before;
}

/** The first run later than `after`. `previous` is the last planned run or the moment the schedule was saved. */
export function nextRun(repeat: Repeat, after: number, previous: number, timeZone: string): number {
  if (repeat.kind === 'hours') {
    const step = repeat.every * HOUR_MS;
    return previous + Math.max(1, Math.floor((after - previous) / step) + 1) * step;
  }
  const [hour, minute] = repeat.time.split(':').map(Number) as [number, number];
  const today = localTime(after, timeZone);
  for (let ahead = 0; ahead <= 8; ahead++) {
    // Date.UTC carries days over into the next month.
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + ahead));
    const weekday = date.getUTCDay() || 7;
    if (repeat.kind === 'weekly' && !repeat.days.includes(weekday)) continue;
    const at = fromLocalTime(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), hour, minute, timeZone);
    if (at > after) return at;
  }
  throw new Error('The schedule never runs.');
}
