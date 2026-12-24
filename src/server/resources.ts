import { execFile } from 'node:child_process';
import { readFile, readdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ResourceSample } from '../shared/api.ts';

const run = promisify(execFile);
const ticksPerSecond = process.platform === 'linux'
  ? run('getconf', ['CLK_TCK']).then(({ stdout }) => Number(stdout)).catch(() => 0)
  : Promise.resolve(0);

/** Process names may themselves contain spaces and closing parentheses. */
export function processCounters(stat: string, status: string) {
  const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
  const kb = /^VmRSS:\s+(\d+) kB/m.exec(status)?.[1];
  return {
    ticks: Number(fields[11]) + Number(fields[12]),
    start: fields[19],
    threads: Number(fields[17]),
    residentMb: kb === undefined ? null : Math.round(Number(kb) / 1024),
  };
}

/** A bounded history for one running server. 100% CPU means one core. */
export class ProcessHistory {
  readonly samples: ResourceSample[] = [];
  private last: { key: string; ticks: number; time: number } | null = null;

  async sample(pid: number | null): Promise<number | null> {
    if (pid === null || process.platform !== 'linux') return null;
    const [stat, status, hz] = await Promise.all([
      readFile(`/proc/${pid}/stat`, 'utf8').catch(() => ''),
      readFile(`/proc/${pid}/status`, 'utf8').catch(() => ''),
      ticksPerSecond,
    ]);
    const { ticks, start, threads, residentMb } = processCounters(stat, status);
    if (!start || !Number.isFinite(ticks) || !Number.isInteger(threads)) return null;
    const key = pid + ':' + start;
    const time = performance.now();
    const last = this.last;
    if (last && last.key !== key) this.samples.length = 0;
    const elapsed = last ? time - last.time : 0;
    const cpuPercent = last?.key === key && hz > 0 && elapsed >= 250 && ticks >= last.ticks
      ? Math.round((ticks - last.ticks) * 1_000_000 / (hz * elapsed)) / 10 : null;
    if (!last || key !== last.key || elapsed >= 250) {
      this.last = { key, ticks, time };
      const at = Date.now();
      this.samples.push({ at, cpuPercent, residentMb, threads });
      while (this.samples.length > 120 || this.samples[0]!.at < at - 15 * 60_000) this.samples.shift();
    }
    return residentMb;
  }
}

async function sizeOf(dir: string): Promise<number> {
  if (process.platform === 'linux') {
    const { stdout } = await run('du', ['--bytes', '--one-file-system', '--summarize', '--', dir], { timeout: 60_000 });
    return Number.parseInt(stdout, 10);
  }
  let bytes = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) bytes += await sizeOf(file);
    if (entry.isFile()) bytes += (await lstat(file)).size;
  }
  return bytes;
}

/** Only scan while requested. Share a scan between viewers and keep the result for five minutes. */
export class FolderSizes {
  private cache = new Map<string, { until: number; value: Promise<{ folderBytes: number | null; measuredAt: number | null }> }>();

  get(dir: string) {
    const now = Date.now();
    for (const [key, entry] of this.cache) if (entry.until <= now) this.cache.delete(key);
    const cached = this.cache.get(dir);
    if (cached) return cached.value;
    const value = sizeOf(dir).then((folderBytes) => ({ folderBytes, measuredAt: Date.now() }))
      .catch(() => ({ folderBytes: null, measuredAt: null }));
    this.cache.set(dir, { until: now + 300_000, value });
    return value;
  }
}
