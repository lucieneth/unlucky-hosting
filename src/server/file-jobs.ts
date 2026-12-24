import { createWriteStream } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readdir, rename, rm, statfs } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough, type Readable, type Writable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import type { FastifyReply } from 'fastify';
import { ZipFile } from 'yazl';
import type { Job } from '../shared/api.ts';
import { extractTarGz, extractZip } from './archives.ts';
import { formatSize } from './backups.ts';
import { ApiError, badRequest, conflict, errorMessage } from './errors.ts';
import { clean, entryAt, newPath, openFile, resolveFolder, taken } from './files.ts';
import { exists, isInside, isMissing, resolveInside } from './fs-utils.ts';
import type { Context } from './http.ts';
import type { JobHandle } from './jobs.ts';
import { asAttachment } from './routes/send.ts';
import type { Services } from './services.ts';

/** Work is prepared next to the servers, on the same disk. A backup never sees it and finishing is only a rename. */
const STAGING_PREFIX = '.files-';
const SPARE_BYTES = 512 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 50 * 1024 ** 3;
const MAX_UNPACKED_ENTRIES = 500_000;
/** Packing these again takes time and saves nothing. */
const PACKED = /\.(?:jar|zip|gz|tgz|xz|7z|rar|png|jpe?g|webp|ogg|mp3|mca|mcr)$/i;
const TAR_GZ = /\.(?:tar\.gz|tgz)$/i;

interface PackedEntry {
  /** Path in the server folder. */
  source: string;
  /** Path in the archive. */
  name: string;
  folder: boolean;
  size: number;
  modified: Date;
}

/** Everything below the given paths. Links are left out, they could lead anywhere. */
async function collect(root: string, paths: string[]): Promise<PackedEntry[]> {
  const found: PackedEntry[] = [];
  const visit = async (target: string, source: string, name: string): Promise<void> => {
    const info = await lstat(target).catch(() => null);
    // The running game keeps session.lock locked, and it is of no use elsewhere.
    if (!info || name.includes('\\') || path.basename(target) === 'session.lock') return;
    if (info.isFile()) found.push({ source, name, folder: false, size: info.size, modified: info.mtime });
    if (!info.isDirectory()) return;
    if (name !== '') found.push({ source, name, folder: true, size: 0, modified: info.mtime });
    const children = await readdir(target).catch((error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    });
    for (const child of children) await visit(path.join(target, child), `${source}/${child}`, name === '' ? child : `${name}/${child}`);
  };
  for (const relative of paths) {
    if (clean(relative) === '') await visit(root, '', '');
    else {
      const entry = await entryAt(root, relative);
      await visit(entry.target, entry.relative, entry.name);
    }
  }
  return found;
}

const sizeOf = (entries: PackedEntry[]) => entries.reduce((sum, entry) => sum + entry.size, 0);

async function writeZip(root: string, entries: PackedEntry[], sink: Writable, onProgress: (bytes: number) => void = () => undefined): Promise<void> {
  const zip = new ZipFile();
  const output = zip.outputStream as Readable;
  zip.on('error', (error: Error) => output.destroy(error));
  let current: Readable | null = null;
  let stopped = false;
  let done = 0;
  const add = async () => {
    for (const entry of entries) {
      if (stopped) return;
      if (entry.folder) {
        zip.addEmptyDirectory(entry.name, { mtime: entry.modified });
        continue;
      }
      const file = await openFile(root, entry.source).catch((error: unknown) => {
        // A running server deletes files as it goes.
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      });
      if (!file) continue;
      if (stopped) return file.close();
      current = file.stream();
      zip.addReadStream(current, entry.name, { mtime: entry.modified, compress: !PACKED.test(entry.name) });
      await finished(current);
      onProgress((done += entry.size));
    }
    zip.end();
  };
  const writing = pipeline(output, sink).finally(() => {
    stopped = true;
    current?.destroy();
  });
  const adding = add().catch((error: unknown) => {
    output.destroy(error as Error);
    throw error;
  });
  const [written, added] = await Promise.allSettled([writing, adding]);
  if (written.status === 'rejected') throw written.reason;
  if (added.status === 'rejected') throw added.reason;
}

async function freeSpace(dir: string): Promise<number> {
  const disk = await statfs(dir);
  return disk.bavail * disk.bsize - SPARE_BYTES;
}

async function assertSpace(dir: string, bytes: number): Promise<void> {
  const free = Math.max(0, await freeSpace(dir));
  if (bytes > free) throw conflict(`This can take up to ${formatSize(bytes)} but only ${formatSize(free)} can be used. Nothing was changed.`, 'no-space');
}

function start(services: Services, serverId: string, title: string, work: (job: JobHandle, staging: string) => Promise<string>): Job {
  const { jobs, store, log } = services;
  return jobs.start({ serverId, serverName: store.get(serverId).name, kind: 'files', title }, async (job) => {
    const staging = await mkdtemp(path.join(store.serversDir, STAGING_PREFIX));
    try {
      return await work(job, staging);
    } finally {
      await rm(staging, { recursive: true, force: true }).catch((error: unknown) => log(`Could not remove ${staging}: ${errorMessage(error)}`));
    }
  });
}

/** After a restart: what an interrupted job prepared is of no use. */
export async function removeFileStaging(serversDir: string): Promise<void> {
  for (const name of await readdir(serversDir).catch(() => [])) {
    if (name.startsWith(STAGING_PREFIX)) await rm(path.join(serversDir, name), { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function zipFiles(services: Services, serverId: string, paths: string[], folder: string, wantedName: string): Promise<Job> {
  const root = services.store.dir(serverId);
  const name = /\.zip$/i.test(wantedName) ? wantedName : `${wantedName}.zip`;
  await newPath(root, folder, name);
  for (const relative of paths) await entryAt(root, relative);
  return start(services, serverId, 'Packing files', async (job, staging) => {
    job.update('Reading the files…', null);
    const entries = await collect(root, paths);
    const total = sizeOf(entries);
    await assertSpace(root, total);
    const partial = path.join(staging, 'archive');
    await writeZip(root, entries, createWriteStream(partial, { flags: 'wx' }), (bytes) => job.update('Packing…', total === 0 ? null : Math.min(1, bytes / total)));
    const { target } = await newPath(root, folder, name);
    await rename(partial, target);
    return `Saved ${name}.`;
  });
}

const freeName = async (dir: string, name: string) => {
  if (!(await exists(path.join(dir, name)))) return name;
  const { name: stem, ext } = path.parse(name);
  for (let number = 1; ; number++) {
    const next = `${stem} copy${number === 1 ? '' : ` ${number}`}${ext}`;
    if (!(await exists(path.join(dir, next)))) return next;
  }
};

/** A copy into the same folder gets a new name. Elsewhere a taken name is refused. */
export async function copyFiles(services: Services, serverId: string, paths: string[], folder: string): Promise<Job> {
  const root = services.store.dir(serverId);
  const dir = await resolveFolder(root, folder);
  const names = new Set<string>();
  const copies: { source: string; name: string }[] = [];
  for (const relative of paths) {
    const entry = await entryAt(root, relative);
    const info = await lstat(entry.target);
    if (!info.isFile() && !info.isDirectory()) throw badRequest(`${entry.name} is a link. Links cannot be copied.`);
    if (info.isDirectory() && isInside(entry.target, dir)) throw badRequest(`${entry.name} cannot be copied into itself.`);
    const name = path.dirname(entry.target) === dir ? await freeName(dir, entry.name) : entry.name;
    if (names.has(name)) throw taken(name);
    names.add(name);
    await newPath(root, folder, name);
    copies.push({ source: entry.target, name });
  }
  return start(services, serverId, 'Copying files', async (job, staging) => {
    job.update('Copying…', null);
    await assertSpace(root, sizeOf(await collect(root, paths)));
    for (const { source, name } of copies) {
      await cp(source, path.join(staging, name), {
        recursive: true,
        filter: async (item) => {
          const info = await lstat(item).catch(() => null);
          return info !== null && (info.isFile() || info.isDirectory()) && path.basename(item) !== 'session.lock';
        },
      });
    }
    for (const { name } of copies) {
      if (!(await exists(path.join(staging, name)))) continue;
      await rename(path.join(staging, name), (await newPath(root, folder, name)).target);
    }
    return copies.length === 1 ? `Copied ${copies[0]!.name}.` : `Copied ${copies.length} items.`;
  });
}

export async function unpackFile(services: Services, serverId: string, archive: string, newFolder: string | null, overwrite: boolean): Promise<Job> {
  const root = services.store.dir(serverId);
  if (!/\.zip$/i.test(archive) && !TAR_GZ.test(archive)) throw badRequest('Only .zip and .tar.gz archives can be unpacked.');
  const file = await resolveInside(root, archive);
  if (!(await lstat(file).catch(() => null))?.isFile()) throw badRequest('That archive does not exist any more.');
  const relative = clean(archive);
  const folder = path.posix.dirname(relative) === '.' ? '' : path.posix.dirname(relative);
  if (newFolder !== null) await newPath(root, folder, newFolder);
  return start(services, serverId, 'Unpacking', async (job, staging) => {
    job.update('Unpacking…', null);
    const unpacked = path.join(staging, 'new');
    const maxBytes = Math.min(MAX_UNPACKED_BYTES, Math.max(0, await freeSpace(root)));
    let shown = 0;
    await (TAR_GZ.test(archive) ? extractTarGz : extractZip)(file, unpacked, {
      maxBytes,
      maxEntries: MAX_UNPACKED_ENTRIES,
      onProgress: (bytes) => {
        if (bytes - shown < 10 * 1024 ** 2) return;
        shown = bytes;
        job.update(`Unpacking… ${formatSize(bytes)}`, null);
      },
    });
    if (newFolder !== null) {
      await rename(unpacked, (await newPath(root, folder, newFolder)).target);
      return `Unpacked into ${newFolder}.`;
    }
    job.update('Putting the files in place…', null);
    await merge(root, folder, unpacked, path.join(staging, 'old'), overwrite);
    return 'Unpacked.';
  });
}

/** Looks at everything first. When a move fails later, the old files go back. */
async function merge(root: string, folder: string, unpacked: string, old: string, overwrite: boolean): Promise<void> {
  const folders: string[] = [];
  const files: { from: string; to: string; replaces: boolean }[] = [];
  const existing: string[] = [];
  const visit = async (from: string, relative: string): Promise<void> => {
    const to = await resolveInside(root, relative);
    const info = await lstat(to).catch(() => null);
    if (info && !info.isDirectory()) throw conflict(`${relative} is a file here but a folder in the archive. Nothing was unpacked.`, 'file-exists');
    if (!info) folders.push(to);
    for (const child of await readdir(from, { withFileTypes: true })) {
      const childPath = clean(`${relative}/${child.name}`);
      if (child.isDirectory()) {
        await visit(path.join(from, child.name), childPath);
        continue;
      }
      const target = path.join(to, child.name);
      const present = info ? await lstat(target).catch(() => null) : null;
      if (present && !present.isFile()) throw conflict(`${childPath} is a file in the archive but not here. Nothing was unpacked.`, 'file-exists');
      if (present) existing.push(childPath);
      files.push({ from: path.join(from, child.name), to: target, replaces: present !== null });
    }
  };
  await visit(unpacked, folder);
  if (existing.length > 0 && !overwrite) {
    const which = existing.length === 1 ? `${existing[0]} already exists` : `${existing.length} files already exist, for example ${existing[0]}`;
    throw conflict(`${which}. Nothing was unpacked. Unpack into a new folder, or choose to replace existing files.`, 'file-exists');
  }

  const undo: (() => Promise<unknown>)[] = [];
  try {
    await mkdir(old);
    for (const dir of folders) {
      await mkdir(dir);
      undo.push(() => rm(dir, { recursive: true, force: true }));
    }
    for (const [index, { from, to, replaces }] of files.entries()) {
      if (replaces) {
        const kept = path.join(old, String(index));
        await rename(to, kept);
        undo.push(() => rename(kept, to));
      }
      await rename(from, to);
      undo.push(() => rm(to, { force: true }));
    }
  } catch (error) {
    for (const step of undo.reverse()) await step();
    throw error;
  }
}

/** Packed while it is being sent, so nothing is written to the disk. */
export async function sendFolder(ctx: Context<unknown>, root: string, relative: string): Promise<FastifyReply> {
  const dir = await resolveFolder(root, relative);
  const entries = await collect(root, [relative]);
  const output = new PassThrough();
  asAttachment(ctx.reply, `${path.basename(dir)}.zip`);
  ctx.reply.type('application/octet-stream');
  // A failure in the middle breaks the connection, so the browser reports a failed download.
  writeZip(root, entries, output).catch((error: unknown) => output.destroy(error as Error));
  return ctx.reply.send(output);
}
