import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, open, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { badRequest } from './errors.ts';

export const isMissing = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

/** A crash in the middle leaves the old file untouched. */
export async function writeFileAtomic(file: string, content: string | Buffer): Promise<void> {
  const temporary = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  const mode = await stat(file).then(
    (info) => info.mode & 0o777,
    () => null,
  );
  try {
    const handle = await open(temporary, 'wx');
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (mode !== null) await chmod(temporary, mode);
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function readTextIfExists(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

export async function readJsonIfExists<T>(file: string): Promise<T | null> {
  const content = await readTextIfExists(file);
  if (content === null) return null;
  try {
    return JSON.parse(content) as T;
  } catch {
    return null;
  }
}

export async function exists(file: string): Promise<boolean> {
  return lstat(file).then(
    () => true,
    () => false,
  );
}

/** Opening with this flag fails when the last part of a path is a symlink. Windows has no such flag. */
export const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

const OUTSIDE = 'That path is outside the server folder.';
const WINDOWS_RESERVED = /[:*?"<>|]|[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

export function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..');
}

/**
 * Turns a path from a request into a real one. After following every symlink the result has to be
 * inside the folder, also for a file that does not exist yet.
 */
export async function resolveInside(root: string, relative: string): Promise<string> {
  if (relative.includes('\0') || relative.includes('\\') || path.posix.isAbsolute(relative)) throw badRequest(OUTSIDE, 'outside');
  const parts = relative.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.includes('..')) throw badRequest(OUTSIDE, 'outside');
  if (process.platform === 'win32' && parts.some((part) => WINDOWS_RESERVED.test(part))) throw badRequest('That name cannot be used.');
  const realRoot = await realpath(root);
  let existing = path.join(realRoot, ...parts);
  const missing: string[] = [];
  for (;;) {
    try {
      const real = await realpath(existing);
      if (!isInside(realRoot, real)) throw badRequest(OUTSIDE, 'outside');
      return path.join(real, ...missing);
    } catch (error) {
      if (!isMissing(error)) throw error;
      // A symlink that leads nowhere could be filled in later from the other side.
      if (await exists(existing)) throw badRequest(OUTSIDE, 'outside');
      missing.unshift(path.basename(existing));
      existing = path.dirname(existing);
    }
  }
}
