import { spawn, type ChildProcess } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { chmod, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { extractZip } from './archives.ts';
import { downloadFile } from './download.ts';
import { ApiError } from './errors.ts';

const MB = 1024 * 1024;
const VERSION = '0.20.0';
/** From SHA256SUMS of the release: https://github.com/restic/restic/releases/tag/v0.20.0 */
const BUILDS: Record<string, { file: string; sha256: string }> = {
  'linux-x64': { file: 'linux_amd64.bz2', sha256: '0ccd9fa7885074a24603b051e01bf9bd8b5e45d6a1791e9d9887e9e9372107f7' },
  'linux-arm64': { file: 'linux_arm64.bz2', sha256: '1188daded239bccb5952a01d2ad33e77a0d3dc34f9d9fc1e7fdda618d44938ef' },
  'win32-x64': { file: 'windows_amd64.zip', sha256: 'bba9061c3dce081701ab353ec8cb73a78be73b71a538aad560f2d1067602b7fe' },
};
const NO_REPOSITORY = 10;
const SOME_FILES_UNREADABLE = 3;
const HOST = 'unlucky-hosting';

/** https://restic.readthedocs.io/en/stable/075_scripting.html */
const Snapshot = z.object({
  id: z.string(),
  time: z.string(),
  tags: z.array(z.string()).nullish(),
  summary: z.object({ data_added_packed: z.number().default(0), total_bytes_processed: z.number().default(0) }).nullish(),
});
export interface ResticSnapshot {
  id: string;
  createdAt: number;
  tags: string[];
  addedBytes: number;
  totalBytes: number;
}

export interface BackupResult {
  snapshotId: string;
  addedBytes: number;
  totalBytes: number;
}

type Message = Record<string, unknown> & { message_type?: string };
type Progress = (fraction: number) => void;

interface RunResult {
  code: number;
  messages: Message[];
  output: string;
  errors: string;
}

/**
 * Every method here reads or writes the backup disk, which sleeps most of the day.
 * Only backups.ts calls it, and only for a real backup or restore.
 */
export class Restic {
  private readonly dataDir: string;
  private readonly repository: string;
  private readonly binary: string;
  private readonly children = new Set<ChildProcess>();

  constructor(dataDir: string, repository: string) {
    this.dataDir = dataDir;
    this.repository = repository;
    this.binary = path.join(dataDir, 'tools', `restic-${VERSION}${process.platform === 'win32' ? '.exe' : ''}`);
  }

  /** Downloads restic when it is missing. It does not touch the backup disk. */
  async ensure(onProgress: (message: string, fraction: number | null) => void): Promise<void> {
    if (existsSync(this.binary)) return;
    const build = BUILDS[`${process.platform}-${process.arch}`];
    if (!build) throw new ApiError(500, 'unsupported', `Backups are not available for ${process.platform} ${process.arch}.`);
    const message = 'Downloading the backup tool…';
    onProgress(message, null);
    const folder = path.dirname(this.binary);
    await mkdir(folder, { recursive: true });
    const archive = path.join(folder, `restic.${build.file}`);
    const unpacked = path.join(folder, 'restic.unpacked');
    try {
      await downloadFile(archive, {
        url: `https://github.com/restic/restic/releases/download/v${VERSION}/restic_${VERSION}_${build.file}`,
        sha256: build.sha256,
        maxBytes: 100 * MB,
        onProgress: (fraction) => onProgress(message, fraction),
      });
      if (build.file.endsWith('.zip')) {
        await extractZip(archive, unpacked, { maxBytes: 200 * MB, maxEntries: 10 });
        await rename(path.join(unpacked, (await readdir(unpacked))[0]!), this.binary);
      } else {
        await unpackBzip2(archive, unpacked);
        await chmod(unpacked, 0o755);
        await rename(unpacked, this.binary);
      }
    } finally {
      await rm(archive, { force: true });
      await rm(unpacked, { recursive: true, force: true });
    }
  }

  close(): void {
    for (const child of this.children) child.kill('SIGTERM');
  }

  private async run(args: string[], options: { cwd?: string; onProgress?: Progress } = {}): Promise<RunResult> {
    const cache = path.join(this.dataDir, 'cache', 'restic');
    const temporary = path.join(this.dataDir, 'tmp');
    await mkdir(cache, { recursive: true });
    await mkdir(temporary, { recursive: true });
    const all = [...args, '--json', '--insecure-no-password', '--retry-lock', '5m'];
    // Low priority, so the game does not stutter. It also ends together with the web process, so two never run at once.
    const [command, commandArgs]: [string, string[]] =
      process.platform === 'linux' ? ['setpriv', ['--pdeathsig', 'TERM', 'nice', '-n', '19', this.binary, ...all]] : [this.binary, all];
    const child = spawn(command, commandArgs, {
      cwd: options.cwd ?? this.dataDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        PATH: process.env['PATH'],
        ...(process.platform === 'win32' ? { SystemRoot: process.env['SystemRoot'] } : {}),
        HOME: this.dataDir,
        TZ: process.env['TZ'],
        TMPDIR: temporary,
        TMP: temporary,
        TEMP: temporary,
        GOMAXPROCS: '2',
        RESTIC_REPOSITORY: this.repository,
        RESTIC_CACHE_DIR: cache,
        RESTIC_PROGRESS_FPS: '2',
      },
    });
    const result: RunResult = { code: -1, messages: [], output: '', errors: '' };
    const exited = new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code ?? -1));
    });
    this.children.add(child);
    child.once('close', () => this.children.delete(child));
    if (process.platform === 'win32' && child.pid) lowerPriority(child.pid);
    const read = (line: string): void => {
      const message = parse(line);
      if (!message) {
        result.output += `${line}\n`;
      } else if (message.message_type === 'status') {
        if (typeof message['percent_done'] === 'number') options.onProgress?.(message['percent_done']);
      } else {
        result.messages.push(message);
      }
    };
    createInterface({ input: child.stdout }).on('line', read);
    createInterface({ input: child.stderr }).on('line', (line) => {
      const message = parse(line);
      if (message) result.messages.push(message);
      else result.errors += `${line}\n`;
    });
    result.code = await exited;
    return result;
  }

  private async expect(args: string[], options: { cwd?: string; onProgress?: Progress } = {}): Promise<RunResult> {
    const result = await this.run(args, options);
    if (result.code !== 0) throw failure(result);
    return result;
  }

  /** The id of the repository, or null when there is none. */
  async repositoryId(): Promise<string | null> {
    const result = await this.run(['cat', 'config']);
    if (result.code === NO_REPOSITORY) return null;
    if (result.code !== 0) throw failure(result);
    const text = result.output || result.messages.map((message) => JSON.stringify(message)).join('');
    return z.object({ id: z.string() }).parse(JSON.parse(text)).id;
  }

  async createRepository(): Promise<void> {
    await this.expect(['init']);
  }

  /** Removes only locks of processes that no longer exist. */
  async unlock(): Promise<void> {
    await this.expect(['unlock']);
  }

  /** Stored relative to the folder, so a backup does not depend on where the servers are. */
  async backup(folder: string, tags: string[], excludes: string[], onProgress: Progress): Promise<BackupResult> {
    const result = await this.run(
      ['backup', '.', '--host', HOST, ...tags.flatMap((tag) => ['--tag', tag]), ...excludes.flatMap((name) => ['--exclude', path.join(folder, name)])],
      { cwd: folder, onProgress },
    );
    const summary = result.messages.find((message) => message.message_type === 'summary');
    const snapshotId = typeof summary?.['snapshot_id'] === 'string' ? summary['snapshot_id'] : null;
    if (result.code === SOME_FILES_UNREADABLE && snapshotId !== null) {
      // A running server deletes files all the time. Only a file that still exists is a problem.
      const unread = result.messages.filter((message) => message.message_type === 'error');
      const items = unread.map((message) => String(message['item'] ?? ''));
      const real = items.filter((item) => item === '' || existsSync(path.resolve(folder, item)));
      if (real.length > 0 || items.length === 0) {
        await this.forget([snapshotId]);
        throw new ApiError(500, 'backup-incomplete', `Some files could not be read, for example ${path.relative(folder, path.resolve(folder, real[0] ?? '.')) || 'the server folder'}.`);
      }
    } else if (result.code !== 0 || snapshotId === null) {
      throw failure(result);
    }
    return { snapshotId, addedBytes: Number(summary!['data_added_packed'] ?? 0), totalBytes: Number(summary!['total_bytes_processed'] ?? 0) };
  }

  /** Restores one folder of a backup. "/" is everything. */
  async restore(snapshotId: string, folder: string, target: string, onProgress: Progress): Promise<void> {
    if (!(await this.restoreIfPresent(snapshotId, folder, target, onProgress))) throw new ApiError(404, 'not-in-backup', `The backup does not contain ${folder}.`);
  }

  /** False when the backup has no such folder. */
  async restoreIfPresent(snapshotId: string, folder: string, target: string, onProgress: Progress): Promise<boolean> {
    const result = await this.run(['restore', `${snapshotId}:${folder}`, '--target', target], { onProgress });
    if (result.code === 0) return true;
    const error = failure(result);
    if (/^The backup tool failed: path .*: not found$/.test(error.message)) return false;
    throw error;
  }

  /** Null when the backup has no such file. */
  async readFile(snapshotId: string, file: string): Promise<string | null> {
    const result = await this.run(['dump', snapshotId, file]);
    return result.code === 0 ? result.output : null;
  }

  async snapshots(): Promise<ResticSnapshot[]> {
    const { output } = await this.expect(['snapshots']);
    return z
      .array(Snapshot)
      .parse(JSON.parse(output || '[]'))
      .map((snapshot) => ({
        id: snapshot.id,
        createdAt: Date.parse(snapshot.time),
        tags: snapshot.tags ?? [],
        addedBytes: snapshot.summary?.data_added_packed ?? 0,
        totalBytes: snapshot.summary?.total_bytes_processed ?? 0,
      }));
  }

  async forget(ids: string[]): Promise<void> {
    await this.expect(['forget', ...ids]);
  }

  /** Forgets backups that have all the tags and are not covered by the rules. */
  async forgetByRules(tags: string[], rules: string[]): Promise<void> {
    await this.expect(['forget', '--tag', tags.join(','), '--group-by', '', ...rules]);
  }

  async prune(): Promise<void> {
    await this.expect(['prune']);
  }

  async check(): Promise<void> {
    await this.expect(['check']);
  }

  async sizeBytes(): Promise<number> {
    let total = 0;
    for (const entry of await readdir(this.repository, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) total += (await stat(path.join(entry.parentPath, entry.name)).catch(() => null))?.size ?? 0;
    }
    return total;
  }
}

function lowerPriority(pid: number): void {
  try {
    os.setPriority(pid, os.constants.priority.PRIORITY_LOW);
  } catch {
    // It has already finished.
  }
}

async function unpackBzip2(archive: string, target: string): Promise<void> {
  const child = spawn('bzip2', ['-dc'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  exited.catch(() => undefined);
  try {
    await Promise.all([pipeline(createReadStream(archive), child.stdin), pipeline(child.stdout, createWriteStream(target)), exited]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ApiError(500, 'bzip2-missing', 'The program bzip2 is missing. It is needed once to unpack the backup tool.');
    throw error;
  }
  if ((await exited) !== 0) throw new ApiError(500, 'unpack-failed', 'The backup tool could not be unpacked.');
}

/** Lists come as one JSON array and are kept as text. */
function parse(line: string): Message | null {
  if (!line.startsWith('{')) return null;
  try {
    const message = JSON.parse(line) as Message;
    return 'message_type' in message || 'struct_type' in message ? message : null;
  } catch {
    return null;
  }
}

function failure(result: RunResult): ApiError {
  const exit = result.messages.findLast((message) => message.message_type === 'exit_error');
  const text = String(exit?.['message'] ?? result.errors).replace(/^Fatal: /, '').trim().split('\n')[0];
  if (/no space left/i.test(text ?? '')) return new ApiError(500, 'backup-disk-full', 'The backup disk is full.');
  return new ApiError(500, 'backup-tool', `The backup tool failed: ${text || `exit code ${result.code}`}`);
}
