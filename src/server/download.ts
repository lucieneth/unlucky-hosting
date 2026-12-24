import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { z } from 'zod';
import { ApiError, errorMessage } from './errors.ts';
import { USER_AGENT } from './version.ts';

const HEADERS = { 'user-agent': USER_AGENT };
const IDLE_TIMEOUT_MS = 30_000;

const failed = (url: string, reason: string, status?: number) =>
  new ApiError(
    502,
    'download-failed',
    `Could not download from ${new URL(url).host}: ${reason}. Check the internet connection and try again.`,
    status === undefined ? undefined : { status },
  );

async function request(url: string, signal: AbortSignal, body?: unknown): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, {
      signal,
      ...(body === undefined ? { headers: HEADERS } : { method: 'POST', headers: { ...HEADERS, 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
  } catch (error) {
    throw failed(url, errorMessage((error as Error).cause ?? error));
  }
  if (!response.ok) throw failed(url, `the site answered with ${response.status}`, response.status);
  return response;
}

/** Asks with GET, or with POST when there is something to send. */
export async function fetchJson<T extends z.ZodType>(url: string, schema: T, options: { body?: unknown; timeoutMs?: number } = {}): Promise<z.output<T>> {
  const response = await request(url, AbortSignal.timeout(options.timeoutMs ?? IDLE_TIMEOUT_MS), options.body);
  const parsed = schema.safeParse(await response.json().catch(() => undefined));
  if (!parsed.success) throw failed(url, 'the answer was not what this application expects');
  return parsed.data;
}

/** For short lists and checksums that are not offered as JSON. */
export async function fetchText(url: string, timeoutMs = IDLE_TIMEOUT_MS): Promise<string> {
  const response = await request(url, AbortSignal.timeout(timeoutMs));
  return response.text().catch((error: unknown) => {
    throw failed(url, errorMessage(error));
  });
}

const ALGORITHMS = ['sha512', 'sha256', 'sha1', 'md5'] as const;

/** From the source that offers the file, in the strongest form it has. Without a match nothing is kept. */
export type Checksum = { [Name in (typeof ALGORITHMS)[number]]: Record<Name, string> }[(typeof ALGORITHMS)[number]];

/** Only for a source that offers no checksum. The caller has to check the content itself. */
export type Unchecked = { unchecked: true };

export type DownloadOptions = (Checksum | Unchecked) & {
  url: string;
  maxBytes: number;
  onProgress?: (fraction: number | null) => void;
};

/** Downloads to a temporary name and renames it only after the checksum matched. */
export async function downloadFile(target: string, options: DownloadOptions): Promise<void> {
  if (!options.url.startsWith('https://')) throw failed(options.url, 'the address is not secure');
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.part`;
  const expected = options as Partial<Record<(typeof ALGORITHMS)[number], string>>;
  const algorithm = ALGORITHMS.find((name) => expected[name] !== undefined);
  if (!algorithm && !('unchecked' in options)) throw failed(options.url, 'there is no checksum for the file');
  const abort = new AbortController();
  let idle = setTimeout(() => abort.abort(), IDLE_TIMEOUT_MS);
  try {
    const response = await request(options.url, abort.signal);
    const total = Number(response.headers.get('content-length')) || null;
    const hash = createHash(algorithm ?? 'sha256');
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
    if (algorithm && hash.digest('hex') !== expected[algorithm]!.toLowerCase()) throw failed(options.url, 'the file does not match its checksum');
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    if (error instanceof ApiError) throw error;
    throw failed(options.url, abort.signal.aborted ? 'the connection stalled' : errorMessage(error));
  } finally {
    clearTimeout(idle);
  }
}
