import { readFileSync } from 'node:fs';
import os from 'node:os';

export interface HostMemory {
  totalMb: number;
  /** Memory a new process could get, including cache the system gives back on demand. */
  availableMb: number;
}

const MB = 1024 * 1024;

/** A server may use its heap plus this much for everything outside the heap. */
export const MEMORY_OVERHEAD = 1.15;

export function requiredMemoryMb(heapMb: number): number {
  return Math.ceil(heapMb * MEMORY_OVERHEAD);
}

/**
 * Works out free memory from /proc/meminfo and the ZFS cache statistics.
 *
 * Linux does not count the ZFS cache (ARC) in MemAvailable even though ZFS shrinks it when programs
 * need memory (https://github.com/openzfs/zfs/issues/10255). On TrueNAS the cache usually fills
 * most of the RAM, so the part above its minimum is added back.
 */
export function parseHostMemory(meminfo: string, arcstats: string | null): HostMemory {
  const kb = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(meminfo)?.[1] ?? 0);
  const total = kb('MemTotal') * 1024;
  let available = kb('MemAvailable') * 1024;
  if (arcstats) {
    const stat = (name: string) => Number(new RegExp(`^${name}\\s+\\d+\\s+(\\d+)`, 'm').exec(arcstats)?.[1] ?? 0);
    available += Math.max(0, stat('size') - stat('c_min'));
  }
  return { totalMb: Math.round(total / MB), availableMb: Math.round(Math.min(available, total) / MB) };
}

function readOptional(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

export function readHostMemory(): HostMemory {
  const meminfo = process.platform === 'linux' ? readOptional('/proc/meminfo') : null;
  if (meminfo) return parseHostMemory(meminfo, readOptional('/proc/spl/kstat/zfs/arcstats'));
  return { totalMb: Math.round(os.totalmem() / MB), availableMb: Math.round(os.freemem() / MB) };
}
