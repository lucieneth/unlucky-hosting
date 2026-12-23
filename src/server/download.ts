import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { z } from 'zod';
import { ApiError, errorMessage } from './errors.ts';
import { APP_VERSION } from './version.ts';

const HEADERS = { 'user-agent': `lucieneth/unlucky-hosting/${APP_VERSION}` };
const IDLE_TIMEOUT_MS = 30_000;

const failed = (url: string, reason: string) =>
  new ApiError(502, 'download-failed', `Could not download from ${new URL(url).host}: ${reason}. Check the internet connection and try again.`);

async function request(url: string, signal: AbortSignal): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { headers: HEADERS, signal });
  } catch (error) {
    throw failed(url, errorMessage((error as Error).cause ?? error));
  }
  if (!response.ok) throw failed(url, `the site answered with ${response.status}`);
  return response;
}

export async function fetchJson<T extends z.ZodType>(url: string, schema: T): Promise<z.output<T>> {
  const response = await request(url, AbortSignal.timeout(IDLE_TIMEOUT_MS));
  const parsed = schema.safeParse(await response.json().catch(() => undefined));
  if (!parsed.success) throw failed(url, 'the answer was not what this application expects');
  return parsed.data;
}

export interface DownloadOptions {
  url: string;
  /** From the source that offers the file. Without a match nothing is kept. */
  sha256: string;
  maxBytes: number;
  onProgress?: (fraction: number | null) => void;
}

/** Downloads to a temporary name and renames it only after the checksum matched. */
export async function downloadFile(target: string, options: DownloadOptions): Promise<void> {
  if (!options.url.startsWith('https://')) throw failed(options.url, 'the address is not secure');
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.part`;
  const abort = new AbortController();
  let idle = setTimeout(() => abort.abort(), IDLE_TIMEOUT_MS);
  try {
    const response = await request(options.url, abort.signal);
    const total = Number(response.headers.get('content-length')) || null;
    const hash = createHash('sha256');
    let received = 0;
    const measure = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        clearTimeout(idle);
        idle = setTimeout(() => abort.abort(), IDLE_TIMEOUT_MS);
        received += chunk.length;
        if (received > options.maxBytes) return done(failed(options.url, 'the file is larger than expected'));
        hash.update(chunk);
        options.onProgress?.(total ? Math.min(received / total, 1) : null);
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as never), measure, createWriteStream(temporary));
    if (hash.digest('hex') !== options.sha256.toLowerCase()) throw failed(options.url, 'the file does not match its checksum');
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    if (error instanceof ApiError) throw error;
    throw failed(options.url, abort.signal.aborted ? 'the connection stalled' : errorMessage(error));
  } finally {
    clearTimeout(idle);
  }
}
