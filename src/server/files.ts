import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FileContent, FileEntry, FileList } from '../shared/api.ts';
import { ApiError, badRequest, conflict, notFound } from './errors.ts';
import { exists, isInside, isMissing, NO_FOLLOW, resolveInside, writeFileAtomic } from './fs-utils.ts';

export const MAX_TEXT_BYTES = 2 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024 * 1024;

const NOT_TEXT = 'This file is not text. Download it instead.';
const BINARY = /\.(?:jar|zip|gz|tgz|xz|7z|rar|png|jpe?g|gif|webp|ico|mca|mcr|dat|dat_old|dat_mcr|nbt|schem|schematic|litematic|db|sqlite|lock|class|so|dll|exe|ogg|mp3|wav|bin|tmp)$/i;

const versionOf = (content: Buffer) => createHash('sha256').update(content).digest('hex');
export const clean = (relative: string) => relative.split('/').filter((part) => part !== '' && part !== '.').join('/');

/** Files of one server. Every path goes through resolveInside. */
export async function listFiles(root: string, relative: string): Promise<FileList> {
  const dir = await resolveInside(root, relative);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isMissing(error)) throw notFound('That folder does not exist any more.');
    throw error;
  }
  const entries = await Promise.all(
    names.map(async (name): Promise<FileEntry | null> => {
      const info = await lstat(path.join(dir, name)).catch(() => null);
      if (!info) return null;
      const kind = info.isSymbolicLink() ? 'link' : info.isDirectory() ? 'folder' : 'file';
      const editable = kind === 'file' && info.size <= MAX_TEXT_BYTES && !BINARY.test(name);
      return { name, kind, size: kind === 'file' ? info.size : 0, modifiedAt: Math.round(info.mtimeMs), editable };
    }),
  );
  const order = { folder: 0, link: 1, file: 1 };
  return {
    path: clean(relative),
    entries: entries
      .filter((entry) => entry !== null)
      .sort((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name, 'en', { numeric: true })),
  };
}

export interface OpenedFile {
  name: string;
  size: number;
  stream: () => Readable;
  close: () => Promise<void>;
  read: () => Promise<Buffer>;
}

/** The check of the path and the opened file are the same thing, so nobody can swap it in between. */
export async function openFile(root: string, relative: string): Promise<OpenedFile> {
  const file = await resolveInside(root, relative);
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | NO_FOLLOW | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (isMissing(error)) throw notFound('That file does not exist any more.');
    if ((error as NodeJS.ErrnoException).code === 'EISDIR') throw badRequest('That is a folder.');
    throw error;
  }
  const info = await handle.stat();
  if (!info.isFile()) {
    await handle.close();
    throw badRequest('That is not a file.');
  }
  return {
    name: path.basename(file),
    size: info.size,
    stream: () => handle.createReadStream({ end: Math.max(0, info.size - 1) }),
    close: () => handle.close(),
    read: () => handle.readFile(),
  };
}

export async function readText(root: string, relative: string): Promise<FileContent> {
  const file = await openFile(root, relative);
  try {
    if (file.size > MAX_TEXT_BYTES) throw badRequest('This file is too big to edit here. Download it instead.', 'too-big');
    const content = await file.read();
    if (content.includes(0)) throw badRequest(NOT_TEXT, 'not-text');
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content);
      return { path: clean(relative), content: text, version: versionOf(content) };
    } catch {
      throw badRequest(NOT_TEXT, 'not-text');
    }
  } finally {
    await file.close();
  }
}

/** Refuses to overwrite a file that changed since it was opened, unless version is null. */
export async function saveText(root: string, relative: string, content: string, version: string | null): Promise<string> {
  const data = Buffer.from(content, 'utf8');
  if (data.length > MAX_TEXT_BYTES) throw badRequest('This file is too big to edit here.', 'too-big');
  const target = await resolveInside(root, relative);
  if (target === (await realpath(root))) throw badRequest('That is a folder.');
  const info = await lstat(target).catch(() => null);
  if (info && !info.isFile()) throw badRequest('That is not a file.');
  if (version !== null) {
    if (!info) throw conflict('This file was deleted in the meantime.', 'file-changed');
    if ((await readText(root, relative)).version !== version) {
      throw conflict('This file changed on the disk after you opened it.', 'file-changed');
    }
  }
  await writeFileAtomic(target, data);
  return versionOf(data);
}

function checkName(name: string): void {
  if (/[/\\]/.test(name) || name === '.' || name === '..' || name.trim() === '' || /\p{Cc}/u.test(name)) throw badRequest('That name cannot be used.');
}

export const taken = (name: string) => conflict(`${name} already exists here. Choose another name.`, 'file-exists');

export async function resolveFolder(root: string, relative: string): Promise<string> {
  const dir = await resolveInside(root, relative);
  if (!(await lstat(dir).catch(() => null))?.isDirectory()) throw notFound('That folder does not exist any more.');
  return dir;
}

/** Where a new file or folder goes. Refuses a name that is taken. */
export async function newPath(root: string, folder: string, name: string): Promise<{ relative: string; target: string }> {
  checkName(name);
  const dir = await resolveFolder(root, folder);
  const relative = clean(`${folder}/${name}`);
  // Checked by itself first, because a link to nowhere would be refused as a path.
  if (await exists(path.join(dir, name))) throw taken(name);
  return { relative, target: await resolveInside(root, relative) };
}

/** Something to delete, rename or move. Only the folder above it is followed, so a link stands for itself and never for its target. */
export async function entryAt(root: string, relative: string): Promise<{ relative: string; name: string; target: string }> {
  const wanted = clean(relative);
  if (wanted === '') throw badRequest('The server folder itself cannot be changed here.');
  const parent = await resolveInside(root, path.posix.dirname(wanted) === '.' ? '' : path.posix.dirname(wanted));
  await resolveInside(root, wanted).catch((error: unknown) => {
    if (!(error instanceof ApiError)) throw error;
  });
  const name = path.posix.basename(wanted);
  if (name === '..' || name.includes('\\')) throw badRequest('That path is outside the server folder.', 'outside');
  const target = path.join(parent, name);
  if (!(await exists(target))) throw notFound(`${name} does not exist any more.`);
  return { relative: wanted, name, target };
}

export async function createEntry(root: string, folder: string, name: string, kind: 'file' | 'folder'): Promise<string> {
  const { relative, target } = await newPath(root, folder, name);
  if (kind === 'folder') await mkdir(target);
  else await writeFile(target, '', { flag: 'wx' });
  return relative;
}

export async function renameEntry(root: string, relative: string, name: string): Promise<{ from: string; to: string }> {
  const entry = await entryAt(root, relative);
  const folder = path.posix.dirname(entry.relative);
  const { relative: to, target } = await newPath(root, folder === '.' ? '' : folder, name);
  await rename(entry.target, target);
  return { from: entry.relative, to };
}

/** Checks everything before the first file moves, so a taken name does not leave half of them behind. */
export async function moveEntries(root: string, paths: string[], folder: string): Promise<string[]> {
  const dir = await resolveFolder(root, folder);
  const names = new Set<string>();
  const moves: { from: string; to: string; relative: string }[] = [];
  for (const relative of paths) {
    const entry = await entryAt(root, relative);
    if (isInside(entry.target, dir)) throw badRequest(`${entry.name} cannot be moved into itself.`);
    if (names.has(entry.name)) throw taken(entry.name);
    names.add(entry.name);
    moves.push({ from: entry.target, to: (await newPath(root, folder, entry.name)).target, relative: entry.relative });
  }
  for (const { from, to } of moves) await rename(from, to);
  return moves.map((move) => move.relative);
}

export async function uploadFile(root: string, folder: string, name: string, overwrite: boolean, content: Readable): Promise<string> {
  checkName(name);
  const dir = await resolveFolder(root, folder);
  const relative = clean(`${folder}/${name}`);
  const target = await resolveInside(root, relative);
  const existing = await lstat(target).catch(() => null);
  if (existing && !existing.isFile()) throw badRequest('There is a folder with that name.');
  if (existing && !overwrite) throw conflict(`${name} already exists. Replace it?`, 'file-exists');

  const partial = path.join(dir, `.${name.slice(0, 200)}.upload`);
  await unlink(partial).catch(() => undefined);
  let size = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      done(size > MAX_UPLOAD_BYTES ? new ApiError(413, 'too-big', 'That file is too big.') : null, chunk);
    },
  });
  try {
    await pipeline(content, limit, createWriteStream(partial, { flags: 'wx' }));
    if (!overwrite && (await exists(target))) throw conflict(`${name} already exists. Replace it?`, 'file-exists');
    await rename(partial, target);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
  return relative;
}

export async function deleteFile(root: string, relative: string): Promise<string> {
  const entry = await entryAt(root, relative);
  await rm(entry.target, { recursive: true });
  return entry.relative;
}
