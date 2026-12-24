import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { entries } from 'tar';
import yauzl from 'yauzl';
import { ApiError, errorMessage } from './errors.ts';

export interface ExtractOptions {
  /** Leading folders to drop from every path. */
  strip?: number;
  maxBytes: number;
  maxEntries: number;
  /** Leaves links out instead of refusing the archive. */
  skipLinks?: boolean;
  onProgress?: (bytes: number) => void;
}

const refuse = (reason: string) => new ApiError(400, 'bad-archive', `The archive was refused: ${reason}.`);

/** Decides where one entry goes. Returns null for entries above the stripped folder. */
function targetFor(root: string, name: string, strip: number): string | null {
  if (name.includes('\0') || name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw refuse('it contains a path outside its folder');
  }
  const parts = name.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.includes('..')) throw refuse('it contains a path outside its folder');
  const kept = parts.slice(strip);
  return kept.length === 0 ? null : path.join(root, ...kept);
}

/** Counts what is really unpacked, because sizes written in an archive can lie. */
class Limits {
  private entries = 0;
  private bytes = 0;
  private readonly options: ExtractOptions;

  constructor(options: ExtractOptions) {
    this.options = options;
  }

  entry(): void {
    if (++this.entries > this.options.maxEntries) throw refuse('it contains too many files');
  }

  counter(): Transform {
    return new Transform({
      transform: (chunk: Buffer, _encoding, done) => {
        this.bytes += chunk.length;
        this.options.onProgress?.(this.bytes);
        done(this.bytes > this.options.maxBytes ? refuse('it is too large when unpacked') : null, chunk);
      },
    });
  }
}

const asRefusal = (error: unknown) => (error instanceof ApiError ? error : refuse(`it is damaged (${errorMessage(error)})`));

export async function extractTarGz(file: string, root: string, options: ExtractOptions): Promise<void> {
  const limits = new Limits(options);
  await mkdir(root, { recursive: true });
  try {
    for await (const entry of entries(createReadStream(file), { strict: true })) {
      limits.entry();
      const target = targetFor(root, entry.path, options.strip ?? 0);
      if (entry.type === 'SymbolicLink' || entry.type === 'Link') {
        if (!options.skipLinks) throw refuse('it contains a link');
        continue;
      }
      if (target === null) continue;
      if (entry.type === 'Directory') {
        await mkdir(target, { recursive: true });
        continue;
      }
      if (entry.type !== 'File' && entry.type !== 'OldFile') throw refuse(`it contains an unsupported entry (${entry.type})`);
      await mkdir(path.dirname(target), { recursive: true });
      const mode = (entry.mode ?? 0o644) & 0o111 ? 0o755 : 0o644;
      await pipeline(Readable.fromWeb(entry.body as never), limits.counter(), createWriteStream(target, { flags: 'wx', mode }));
    }
  } catch (error) {
    throw asRefusal(error);
  }
}

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

export async function extractZip(file: string, root: string, options: ExtractOptions): Promise<void> {
  const limits = new Limits(options);
  await mkdir(root, { recursive: true });
  try {
    const zip = await yauzl.openPromise(file, { autoClose: true, strictFileNames: true });
    try {
      for await (const entry of zip.eachEntry()) {
        limits.entry();
        const target = targetFor(root, entry.fileName, options.strip ?? 0);
        const mode = entry.externalFileAttributes >>> 16;
        if ((mode & S_IFMT) === S_IFLNK) {
          if (!options.skipLinks) throw refuse('it contains a link');
          continue;
        }
        if (target === null) continue;
        if (entry.fileName.endsWith('/')) {
          await mkdir(target, { recursive: true });
          continue;
        }
        await mkdir(path.dirname(target), { recursive: true });
        const content = await zip.openReadStreamPromise(entry);
        await pipeline(content, limits.counter(), createWriteStream(target, { flags: 'wx', mode: mode & 0o111 ? 0o755 : 0o644 }));
      }
    } finally {
      zip.close();
    }
  } catch (error) {
    throw asRefusal(error);
  }
}
