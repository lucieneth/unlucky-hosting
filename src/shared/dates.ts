/** 23 Dec 2026, 17:42 */
export function formatDateIn(timeZone: string | undefined, at: number, withSeconds = false): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: withSeconds ? '2-digit' : undefined,
    hourCycle: 'h23',
  }).formatToParts(at);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? '';
  // The British short form of September has four letters.
  const month = part('month').slice(0, 3);
  return `${part('day')} ${month} ${part('year')}, ${part('hour')}:${part('minute')}${withSeconds ? `:${part('second')}` : ''}`;
}
