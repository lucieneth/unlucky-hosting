import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import type { LogContent, LogFile } from '../shared/api.ts';
import { badRequest, notFound } from './errors.ts';
import { isMissing, resolveInside } from './fs-utils.ts';

const SHOWN_BYTES = 2 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 512 * 1024 * 1024;
const LOG_NAME = /^[^/\\]+\.log(?:\.gz)?$/;

export async function listLogs(serverDir: string): Promise<LogFile[]> {
  const dir = path.join(serverDir, 'logs');
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => LOG_NAME.test(name));
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const files = await Promise.all(
    names.map(async (name) => {
      const info = await stat(path.join(dir, name)).catch(() => null);
      return info?.isFile() ? { name, size: info.size, modifiedAt: Math.round(info.mtimeMs) } : null;
    }),
  );
  return files.filter((file) => file !== null).sort((a, b) => b.modifiedAt - a.modifiedAt);
}

export async function logPath(serverDir: string, name: string): Promise<string> {
  if (!LOG_NAME.test(name)) throw badRequest('That is not a log file.');
  const file = await resolveInside(serverDir, `logs/${name}`);
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) throw notFound('That log does not exist any more.');
  return file;
}

function openLog(file: string): Readable {
  const source = createReadStream(file);
  if (!file.endsWith('.gz')) return source;
  const unpacked = createGunzip();
  source.on('error', (error) => unpacked.destroy(error));
  unpacked.on('close', () => source.destroy());
  return source.pipe(unpacked);
}

/** Keeps only the end of a long log in memory. */
async function readEnd(file: string, limit: number): Promise<{ text: string; truncated: boolean }> {
  const chunks: Buffer[] = [];
  let kept = 0;
  let total = 0;
  for await (const chunk of openLog(file) as AsyncIterable<Buffer>) {
    chunks.push(chunk);
    kept += chunk.length;
    total += chunk.length;
    while (kept - chunks[0]!.length >= limit) kept -= chunks.shift()!.length;
    if (total > MAX_UNPACKED_BYTES) break;
  }
  let text = Buffer.concat(chunks).toString('utf8');
  const truncated = total > kept;
  if (truncated) text = text.slice(text.indexOf('\n') + 1);
  return { text, truncated };
}

export async function readLog(serverDir: string, name: string): Promise<LogContent> {
  try {
    const { text, truncated } = await readEnd(await logPath(serverDir, name), SHOWN_BYTES);
    return { name, content: text, truncated };
  } catch (error) {
    if ((error as { code?: string }).code?.startsWith('Z_')) throw badRequest('That log is damaged and cannot be read.');
    throw error;
  }
}

/** Goes through logs from the newest one until the callback finds what it needs. */
export async function searchLogs<T>(serverDir: string, maxFiles: number, find: (content: string) => T | null): Promise<T | null> {
  for (const { name } of (await listLogs(serverDir)).slice(0, maxFiles)) {
    const start = await readStart(path.join(serverDir, 'logs', name)).catch(() => null);
    const result = start === null ? null : find(start);
    if (result !== null) return result;
  }
  return null;
}

/** The version is written near the start of a log. */
async function readStart(file: string): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of openLog(file) as AsyncIterable<Buffer>) {
    chunks.push(chunk);
    size += chunk.length;
    if (size >= SHOWN_BYTES) break;
  }
  return Buffer.concat(chunks).toString('utf8');
}
