import { describe, expect, it } from 'vitest';
import { fromLocalTime, localTime, nextRun } from '../../src/server/schedule-time.ts';

const ZONE = 'Europe/Prague';
const at = (iso: string) => Date.parse(iso);
const iso = (time: number) => new Date(time).toISOString();
const daily = (time: string) => ({ kind: 'daily', time }) as const;
const next = (repeat: Parameters<typeof nextRun>[0], after: string, previous = after) => iso(nextRun(repeat, at(after), at(previous), ZONE));

describe('local time', () => {
  it('knows summer and winter time', () => {
    expect(iso(fromLocalTime(2027, 1, 15, 4, 0, ZONE))).toBe('2027-01-15T03:00:00.000Z');
    expect(iso(fromLocalTime(2027, 7, 15, 4, 0, ZONE))).toBe('2027-07-15T02:00:00.000Z');
  });

  it('moves a time skipped in spring forward', () => {
    // On 28 March 2027 the clock jumps from 2:00 to 3:00.
    const run = fromLocalTime(2027, 3, 28, 2, 30, ZONE);
    expect(iso(run)).toBe('2027-03-28T01:30:00.000Z');
    expect(localTime(run, ZONE)).toMatchObject({ hour: 3, minute: 30 });
  });

  it('uses the first of two equal times in autumn', () => {
    // On 31 October 2027 the clock returns from 3:00 to 2:00.
    expect(iso(fromLocalTime(2027, 10, 31, 2, 30, ZONE))).toBe('2027-10-31T00:30:00.000Z');
    expect(iso(fromLocalTime(2027, 10, 31, 3, 0, ZONE))).toBe('2027-10-31T02:00:00.000Z');
  });
});

describe('next run', () => {
  it('runs daily at the same local time across a change of the clock', () => {
    expect(next(daily('04:00'), '2027-03-27T00:00:00Z')).toBe('2027-03-27T03:00:00.000Z');
    expect(next(daily('04:00'), '2027-03-27T03:00:00Z')).toBe('2027-03-28T02:00:00.000Z');
    expect(next(daily('04:00'), '2027-10-30T02:00:00Z')).toBe('2027-10-31T03:00:00.000Z');
  });

  it('runs exactly once on the days when the clock changes', () => {
    for (const [from, to] of [
      ['2027-03-27T12:00:00Z', '2027-03-29T12:00:00Z'],
      ['2027-10-30T12:00:00Z', '2027-11-01T12:00:00Z'],
    ] as const) {
      const days: number[] = [];
      for (let time = at(from); (time = nextRun(daily('02:30'), time, time, ZONE)) < at(to); ) days.push(localTime(time, ZONE).day);
      expect(new Set(days).size).toBe(days.length);
      expect(days).toHaveLength(2);
    }
  });

  it('never returns the moment that has just run', () => {
    expect(next(daily('00:05'), '2026-12-31T23:05:00Z')).toBe('2027-01-01T23:05:00.000Z');
  });

  it('finds the next chosen day of the week, also over the end of a year', () => {
    // 31 December 2026 is a Thursday.
    expect(next({ kind: 'weekly', time: '12:00', days: [1] }, '2026-12-31T12:00:00Z')).toBe('2027-01-04T11:00:00.000Z');
    expect(next({ kind: 'weekly', time: '12:00', days: [4, 7] }, '2026-12-31T10:00:00Z')).toBe('2026-12-31T11:00:00.000Z');
    expect(next({ kind: 'weekly', time: '12:00', days: [4] }, '2026-12-31T11:00:00Z')).toBe('2027-01-07T11:00:00.000Z');
  });

  it('keeps the rhythm of hours and skips missed runs', () => {
    const everySix = { kind: 'hours', every: 6 } as const;
    expect(next(everySix, '2027-01-01T10:00:00Z')).toBe('2027-01-01T16:00:00.000Z');
    expect(next(everySix, '2027-01-01T16:00:02Z', '2027-01-01T16:00:00Z')).toBe('2027-01-01T22:00:00.000Z');
    expect(next(everySix, '2027-01-03T11:00:00Z', '2027-01-01T16:00:00Z')).toBe('2027-01-03T16:00:00.000Z');
  });
});
