import type { Software } from '../../shared/api.ts';
import { formatDateIn } from '../../shared/dates.ts';

let timeZone: string | undefined;
/** Times are shown in the zone the schedules run in. */
export function setTimeZone(zone: string): void {
  timeZone = zone;
}

/** 23 Dec 2026, 17:42 */
export function formatDate(at: number, withSeconds = false): string {
  return formatDateIn(timeZone, at, withSeconds);
}

const BROWSERS: [RegExp, string][] = [
  [/Edg/, 'Edge'],
  [/OPR\//, 'Opera'],
  [/SamsungBrowser/, 'Samsung Internet'],
  [/Firefox|FxiOS/, 'Firefox'],
  [/Chrome|CriOS/, 'Chrome'],
  [/Safari/, 'Safari'],
];
const SYSTEMS: [RegExp, string][] = [
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android/, 'Android'],
  [/Windows/, 'Windows'],
  [/Mac OS X|Macintosh/, 'Mac'],
  [/Linux|X11/, 'Linux'],
];
/** "Firefox on Windows" from what the browser says about itself. */
export function deviceName(userAgent: string): string {
  const find = (list: [RegExp, string][]) => list.find(([pattern]) => pattern.test(userAgent))?.[1];
  const browser = find(BROWSERS);
  const system = find(SYSTEMS);
  if (browser && system) return `${browser} on ${system}`;
  return browser ?? system ?? (userAgent.slice(0, 60) || 'Unknown device');
}

/** 17:42:05 */
export function formatTime(at: number): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(at);
}

export function formatDuration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'under a minute';
  const [days, hours] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60)];
  if (days > 0) return `${days}d ${hours}h`;
  return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

export function formatMemory(mb: number): string {
  return `${(mb / 1024).toFixed(1).replace(/\.0$/, '')} GB`;
}

const SOFTWARE: Record<Software, string> = {
  vanilla: 'Vanilla',
  paper: 'Paper',
  purpur: 'Purpur',
  fabric: 'Fabric',
  neoforge: 'NeoForge',
  forge: 'Forge',
  unknown: 'Unknown software',
};
export const softwareName = (software: Software) => SOFTWARE[software];

export function softwareLine(server: { software: Software; mcVersion: string | null }): string {
  return server.mcVersion ? `${softwareName(server.software)} ${server.mcVersion}` : softwareName(server.software);
}

export const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
