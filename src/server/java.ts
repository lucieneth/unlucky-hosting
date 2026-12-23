import { existsSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { JAVA_VERSIONS, type JavaVersion } from '../shared/api.ts';
import { extractTarGz, extractZip } from './archives.ts';
import { downloadFile, fetchJson } from './download.ts';
import { ApiError } from './errors.ts';

const MB = 1024 * 1024;

/** https://api.adoptium.net/q/swagger-ui/ */
const Assets = z
  .array(
    z.object({
      binary: z.object({
        package: z.object({ link: z.url(), checksum: z.string().regex(/^[0-9a-f]{64}$/i), size: z.number() }),
      }),
    }),
  )
  .min(1);

/** Splits 1.21.4, 26.1 or 25w14a into numbers. Snapshots are not comparable and return null. */
function versionNumbers(version: string): number[] | null {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : null;
}

function atLeast(version: number[], minimum: number[]): boolean {
  for (let index = 0; index < minimum.length; index++) {
    const difference = (version[index] ?? 0) - minimum[index]!;
    if (difference !== 0) return difference > 0;
  }
  return true;
}

/** The Java a Minecraft version needs. A number written in the server jar itself always wins. */
export function recommendedJava(mcVersion: string | null, required: number | null = null): JavaVersion | null {
  if (required !== null) return JAVA_VERSIONS.find((version) => version >= required) ?? null;
  const version = mcVersion === null ? null : versionNumbers(mcVersion);
  if (!version) return null;
  if (atLeast(version, [26, 1])) return 25;
  if (atLeast(version, [1, 20, 5])) return 21;
  if (atLeast(version, [1, 17])) return 17;
  return 8;
}

export interface JavaCommand {
  command: string;
  /** Goes before the Java arguments. Only tests use it. */
  prefix: string[];
}

/** Downloads Temurin when a server needs it. Java is never part of the container image. */
export class JavaManager {
  private readonly dir: string;
  private readonly fakeServer: string | null;
  private readonly running = new Map<JavaVersion, Promise<void>>();

  constructor(dataDir: string, fakeServer: string | null = null) {
    this.dir = path.join(dataDir, 'java');
    this.fakeServer = fakeServer;
  }

  private binary(version: JavaVersion): string {
    return path.join(this.dir, String(version), 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
  }

  has(version: JavaVersion): boolean {
    return this.fakeServer !== null || existsSync(this.binary(version));
  }

  command(version: JavaVersion): JavaCommand {
    if (this.fakeServer !== null) return { command: process.execPath, prefix: [this.fakeServer] };
    return { command: this.binary(version), prefix: [] };
  }

  /** Two servers asking for the same version share one download. */
  async ensure(version: JavaVersion, onProgress: (message: string, fraction: number | null) => void): Promise<void> {
    if (this.has(version)) return;
    let running = this.running.get(version);
    if (!running) {
      running = this.install(version, onProgress).finally(() => this.running.delete(version));
      this.running.set(version, running);
    } else {
      onProgress(`Downloading Java ${version}…`, null);
    }
    await running;
  }

  private async install(version: JavaVersion, onProgress: (message: string, fraction: number | null) => void): Promise<void> {
    const architecture = { x64: 'x64', arm64: 'aarch64' }[process.arch as string];
    const os = { linux: 'linux', win32: 'windows' }[process.platform as string];
    if (!architecture || !os) throw new ApiError(500, 'unsupported', `Java cannot be downloaded for ${process.platform} ${process.arch}.`);
    onProgress(`Downloading Java ${version}…`, null);
    const query = new URLSearchParams({ architecture, os, image_type: 'jre', vendor: 'eclipse' });
    const [asset] = await fetchJson(`https://api.adoptium.net/v3/assets/latest/${version}/hotspot?${query}`, Assets);
    const { link, checksum } = asset!.binary.package;
    await mkdir(this.dir, { recursive: true });
    const archive = path.join(this.dir, `${version}.download`);
    const unpacked = path.join(this.dir, `${version}.unpacked`);
    try {
      await downloadFile(archive, {
        url: link,
        sha256: checksum,
        maxBytes: 300 * MB,
        onProgress: (fraction) => onProgress(`Downloading Java ${version}…`, fraction),
      });
      onProgress(`Unpacking Java ${version}…`, null);
      await rm(unpacked, { recursive: true, force: true });
      const options = { strip: 1, maxBytes: 1024 * MB, maxEntries: 20_000, skipLinks: true };
      if (new URL(link).pathname.endsWith('.zip')) await extractZip(archive, unpacked, options);
      else await extractTarGz(archive, unpacked, options);
      const target = path.join(this.dir, String(version));
      await rm(target, { recursive: true, force: true });
      await rename(unpacked, target);
    } finally {
      await rm(archive, { force: true });
      await rm(unpacked, { recursive: true, force: true });
    }
    if (!this.has(version)) throw new ApiError(500, 'java-missing', `Java ${version} was downloaded but does not contain a java program.`);
  }
}
