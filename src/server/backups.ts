import { createHash } from 'node:crypto';
import { access, constants, readdir, stat, statfs } from 'node:fs/promises';
import path from 'node:path';
import type { Backup, BackupOverview, BackupReason, BackupStorage, DeletedServerBackup } from '../shared/api.ts';
import { BackupReason as Reasons } from '../shared/api.ts';
import { settingsFingerprint, withDatabaseCopy } from './app-backup.ts';
import type { Db, KeyValue } from './db.ts';
import { ApiError, conflict, errorMessage, notFound } from './errors.ts';
import { exists } from './fs-utils.ts';
import type { JobHandle, Jobs } from './jobs.ts';
import type { Restic, ResticSnapshot } from './restic.ts';
import { formatGb, type Servers } from './servers.ts';
import type { ServerRecord, ServerStore } from './store.ts';

const DAY_MS = 24 * 60 * 60_000;
const CHECK_EVERY_MS = 30 * DAY_MS;
const SAVE_LIMIT_MS = 5 * 60_000;
const START_LIMIT_MS = 10 * 60_000;
/** Not needed to run the server again. They also stay as they are during a restore. */
export const NOT_BACKED_UP = ['logs', 'crash-reports', 'cache'];
const USUAL_RULES = ['--keep-daily', '7', '--keep-weekly', '4'];
const BEFORE_RESTORE_RULES = ['--keep-within', '30d'];
/** Marks backups of the application itself. They have no server, so they are in no list of backups. */
export const APP_TAG = 'app:database';
const WAKING_UP = 'Waking up the backup disk…';
export const UNCHANGED = 'No changes since last backup';

interface StoredCheck {
  at: number;
  error: string | null;
}

interface StoredAppBackup {
  /** Of the last backup that worked. */
  fingerprint: string | null;
  error: string | null;
}

export const formatSize = (bytes: number) => (bytes < 1024 ** 3 ? `${Math.max(Math.round(bytes / 1024 ** 2), 1)} MB` : formatGb(bytes / 1024 ** 2));

interface Options {
  db: Db;
  kv: KeyValue;
  jobs: Jobs;
  store: ServerStore;
  servers: Servers;
  restic: Restic;
  dataDir: string;
  /** The name of the database inside the data folder. */
  dbFile: string;
  backupsDir: string;
  log: (message: string) => void;
}

/**
 * The backup folder is on disks that sleep most of the day. Everything people see comes from the database,
 * and only `exclusive` work of a real backup or restore touches the folder.
 */
export class Backups {
  private readonly options: Options;
  private last: Promise<unknown> = Promise.resolve();
  private exclusiveCount = 0;
  private scheduledWaiting = 0;
  private maintenanceNeeded = false;

  constructor(options: Options) {
    this.options = options;
  }

  // What people see. Never touches the backup folder.

  overview(serverId: string): BackupOverview {
    const record = this.options.store.get(serverId);
    const check = this.options.kv.get<StoredCheck>('backupCheck');
    return {
      storage: this.options.kv.get<BackupStorage>('backupStorage') ?? { repositoryBytes: null, freeBytes: null, measuredAt: null },
      keep: record.backupKeep,
      lastSuccessAt: record.lastBackupAt,
      lastCheckedAt: record.backupCheckedAt,
      unchanged: record.backupUnchanged,
      error: record.backupError ?? this.appBackup().error ?? check?.error ?? null,
      backups: this.rows('WHERE server_id = ?', serverId),
    };
  }

  find(serverId: string, backupId: string): Backup {
    const [backup] = this.rows('WHERE server_id = ? AND id = ?', serverId, backupId);
    if (!backup) throw notFound('That backup no longer exists.');
    return backup;
  }

  /** Backups of servers that are not in the application any more. */
  async ofDeletedServers(): Promise<DeletedServerBackup[]> {
    const { db, store } = this.options;
    const owners = db.prepare('SELECT id, server_id, server_name FROM backups WHERE server_id NOT IN (SELECT id FROM servers) ORDER BY created_at DESC').all() as {
      id: string;
      server_id: string;
      server_name: string;
    }[];
    return Promise.all(
      owners.map(async (owner) => ({
        serverId: owner.server_id,
        serverName: owner.server_name,
        backup: this.find(owner.server_id, owner.id),
        folderExists: await exists(store.dir(owner.server_id)),
      })),
    );
  }

  private rows(where: string, ...values: unknown[]): Backup[] {
    return this.options.db
      .prepare(
        `SELECT id, created_at AS createdAt, reason, note, added_bytes AS addedBytes, total_bytes AS totalBytes, mc_version AS mcVersion
         FROM backups ${where} ORDER BY created_at DESC`,
      )
      .all(...values) as Backup[];
  }

  /** The disk is not woken up for this. Extra backups are removed after the next automatic backup. */
  setKeep(serverId: string, keep: number | null): void {
    const { store, kv } = this.options;
    if (store.get(serverId).backupKeep === keep) return;
    store.update(serverId, { backupKeep: keep });
    // Remembered over a restart, because a server without changes would not ask for the cleanup again.
    kv.set('backupLimitChanged', true);
  }

  // Making backups

  /** One thing at a time works with the backup disk. */
  async exclusive<T>(job: JobHandle | null, work: () => Promise<T>): Promise<T> {
    if (this.exclusiveCount > 0) job?.update('Waiting for other backup work to finish…');
    this.exclusiveCount += 1;
    const result = this.last.then(work);
    this.last = result.catch(() => undefined);
    try {
      return await result;
    } finally {
      this.exclusiveCount -= 1;
    }
  }

  manual(serverId: string, note: string): string {
    const record = this.options.store.get(serverId);
    const job = this.options.jobs.start({ serverId, serverName: record.name, kind: 'backup', title: 'Backing up' }, async (handle) => {
      const added = await this.exclusive(handle, async () => {
        const result = await this.backUp(serverId, 'manual', note, handle);
        await this.refresh();
        return result;
      });
      return `Backed up. ${formatSize(added)} of new data.`;
    });
    return job.id;
  }

  /** Runs in one row with the other scheduled backups. Returns what to show at the schedule. */
  async scheduled(serverId: string): Promise<string> {
    const { store, jobs } = this.options;
    this.scheduledWaiting += 1;
    try {
      for (;;) {
        await jobs.whenIdle(serverId);
        // The job starts only when its turn comes, so waiting servers can still be used.
        const result = await this.exclusive(null, async () => {
          const record = store.find(serverId);
          if (!record) return UNCHANGED;
          if (jobs.active(serverId)) return null;
          if (await this.isUnchanged(record)) {
            store.update(serverId, { backupUnchanged: true, backupCheckedAt: Date.now() });
            return UNCHANGED;
          }
          if (jobs.active(serverId)) return null;
          let added = 0;
          const job = jobs.start({ serverId, serverName: record.name, kind: 'backup', title: 'Backing up' }, async (handle) => {
            this.maintenanceNeeded = true;
            added = await this.backUp(serverId, 'schedule', '', handle);
          });
          await jobs.finished(job.id);
          return `Backed up. ${formatSize(added)} of new data.`;
        });
        if (result !== null) return result;
      }
    } finally {
      this.scheduledWaiting -= 1;
      if (this.scheduledWaiting === 0 && this.needsMaintenance()) {
        this.maintenanceNeeded = false;
        void this.maintain();
      }
    }
  }

  /** Also after a changed setting, otherwise it would wait until some server changes too. */
  private needsMaintenance(): boolean {
    const { db, kv } = this.options;
    return this.maintenanceNeeded || kv.get<boolean>('backupLimitChanged') === true || this.appBackup().fingerprint !== settingsFingerprint(db);
  }

  private appBackup(): StoredAppBackup {
    return this.options.kv.get<StoredAppBackup>('appBackup') ?? { fingerprint: null, error: null };
  }

  /** Accounts, permissions, schedules, ports and settings of servers. A failure does not stop the cleanup, which may free the space it needs. */
  private async backUpApp(job: JobHandle): Promise<void> {
    const { db, restic, dataDir, dbFile } = this.options;
    job.update('Backing up the settings of the application…');
    try {
      const fingerprint = settingsFingerprint(db);
      const folder = path.join(dataDir, 'app-backup');
      await withDatabaseCopy(db, folder, dbFile, () => restic.backup(folder, [APP_TAG], [], () => undefined));
      this.options.kv.set('appBackup', { fingerprint, error: null } satisfies StoredAppBackup);
    } catch (error) {
      this.appBackupFailed(error);
    }
  }

  private appBackupFailed(error: unknown): void {
    const { kv, log } = this.options;
    const message = `The settings of the application could not be backed up. ${errorMessage(error)}`;
    kv.set('appBackup', { ...this.appBackup(), error: message } satisfies StoredAppBackup);
    log(message);
  }

  /** Call only inside `exclusive`. Returns how much new data was stored. */
  async backUp(serverId: string, reason: BackupReason, note: string, job: JobHandle): Promise<number> {
    const { store, servers, restic } = this.options;
    const record = store.get(serverId);
    try {
      if (!(await exists(store.dir(serverId)))) throw conflict(`The folder ${serverId} is missing in the servers folder.`, 'folder-missing');
      await this.openRepository(job);
      const fingerprint = servers.isUp(serverId) ? null : await fingerprintOf(store.dir(serverId));
      const tags = [
        `server:${serverId}`,
        `reason:${reason}`,
        `name:${encodeURIComponent(record.name)}`,
        ...(note ? [`note:${encodeURIComponent(note)}`] : []),
        ...(record.mcVersion ? [`mc:${encodeURIComponent(record.mcVersion)}`] : []),
      ];
      // Windows does not let anybody read the lock of a running server. That only matters while developing.
      const excludes = process.platform === 'win32' ? [...NOT_BACKED_UP, '**/session.lock'] : NOT_BACKED_UP;
      const result = await this.withSavedWorld(serverId, job, () => {
        job.update('Backing up…', 0);
        return restic.backup(store.dir(serverId), tags, excludes, (fraction) => job.update('Backing up…', fraction));
      });
      const now = Date.now();
      this.insert({
        id: result.snapshotId,
        serverId,
        serverName: record.name,
        createdAt: now,
        reason,
        note,
        addedBytes: result.addedBytes,
        totalBytes: result.totalBytes,
        mcVersion: record.mcVersion,
      });
      store.update(serverId, { backupError: null, backupUnchanged: false, lastBackupAt: now, backupCheckedAt: now, backupFingerprint: servers.isUp(serverId) ? '' : (fingerprint ?? '') });
      return result.addedBytes;
    } catch (error) {
      store.update(serverId, { backupError: errorMessage(error), backupCheckedAt: Date.now() });
      throw error;
    } finally {
      servers.touch();
    }
  }

  /** The first step of all work with the backup disk. It may take about ten seconds before the disk spins. */
  async openRepository(job: JobHandle | null): Promise<void> {
    const { restic, backupsDir, kv } = this.options;
    await restic.ensure((message, fraction) => job?.update(message, fraction));
    job?.update(WAKING_UP);
    try {
      await access(backupsDir, constants.R_OK | constants.W_OK);
    } catch {
      throw new ApiError(500, 'backup-folder', 'The backup folder is missing or this application may not write to it.');
    }
    let id = await restic.repositoryId();
    const known = kv.get<string>('backupRepository');
    if (id === null) {
      // An empty folder instead of the known repository usually means a disk that is not connected.
      if (known !== null) {
        throw new ApiError(500, 'backup-repository', 'The earlier backups are not in the backup folder. Check that the backup disk is connected. The README describes how to start again with an empty folder.');
      }
      await restic.createRepository();
      id = await restic.repositoryId();
    }
    if (id !== known) kv.set('backupRepository', id);
    await restic.unlock();
  }

  /** The world on the disk does not change during the work, and saving is always turned on again. */
  private async withSavedWorld<T>(serverId: string, job: JobHandle, work: () => Promise<T>): Promise<T> {
    const { servers } = this.options;
    if (servers.process(serverId)?.state === 'stopping') await servers.stopAndWait(serverId);
    if (servers.process(serverId)?.state === 'starting') {
      job.update('Waiting until the server starts…');
      await servers.waitFor(serverId, (state) => state !== 'starting', START_LIMIT_MS);
    }
    if (servers.process(serverId)?.state !== 'running') {
      if (servers.isUp(serverId)) throw conflict('The server is still starting. Try again later.', 'busy');
      return work();
    }
    job.remember({ savingOff: true });
    try {
      job.update('Saving the world…');
      await servers.command(serverId, 'save-off');
      // Fabric 26.4.1 can log command replies as system chat. Only accept the server's acknowledgement.
      await servers.commandAndWait(serverId, 'save-all flush', /^(?:System chat: )?Saved the (?:game|world)$/, SAVE_LIMIT_MS);
      return await work();
    } finally {
      await this.savingOn(serverId);
      job.remember({});
    }
  }

  async savingOn(serverId: string): Promise<void> {
    const { servers, log } = this.options;
    if (!servers.isUp(serverId)) return;
    try {
      await servers.command(serverId, 'save-on');
    } catch (error) {
      if (servers.isUp(serverId)) log(`Could not turn saving on again in ${serverId}: ${errorMessage(error)}`);
    }
  }

  private async isUnchanged(record: ServerRecord): Promise<boolean> {
    if (!record.backupFingerprint || record.lastBackupAt === null || this.options.servers.isUp(record.id)) return false;
    if ((record.lastStartedAt ?? 0) >= record.lastBackupAt) return false;
    return (await fingerprintOf(this.options.store.dir(record.id))) === record.backupFingerprint;
  }

  // After the backups, while the disk is awake

  private async maintain(): Promise<void> {
    const { jobs, log, restic, kv, db, store } = this.options;
    try {
      const job = jobs.start({ serverId: null, kind: 'backup-maintenance', title: 'Cleaning up old backups' }, (handle) =>
        this.exclusive(handle, async () => {
          try {
            await this.openRepository(handle);
          } catch (error) {
            this.appBackupFailed(error);
            throw error;
          }
          await this.backUpApp(handle);
          handle.update('Removing old backups…');
          kv.set('backupLimitChanged', false);
          for (const serverId of db.prepare('SELECT DISTINCT server_id FROM backups').pluck().all() as string[]) {
            const keep = store.find(serverId)?.backupKeep ?? null;
            await restic.forgetByRules([`server:${serverId}`, 'reason:schedule'], keep === null ? USUAL_RULES : ['--keep-last', String(keep)]);
            await restic.forgetByRules([`server:${serverId}`, 'reason:before-restore'], BEFORE_RESTORE_RULES);
          }
          await restic.forgetByRules([APP_TAG], USUAL_RULES);
          await restic.prune();
          const check = kv.get<StoredCheck>('backupCheck');
          if (check === null || check.error !== null || Date.now() - check.at > CHECK_EVERY_MS) {
            handle.update('Checking the backups…');
            const error = await restic.check().then(
              () => null,
              (reason: unknown) => `The check of the backups found a problem. ${errorMessage(reason)}`,
            );
            kv.set('backupCheck', { at: Date.now(), error } satisfies StoredCheck);
            if (error) log(error);
          }
          await this.refresh();
        }),
      );
      await jobs.finished(job.id);
    } catch (error) {
      log(`Cleaning up old backups failed: ${errorMessage(error)}`);
    }
  }

  /** Reads the list, sizes and free space into the database. Call only inside `exclusive`. */
  async refresh(): Promise<void> {
    const { restic, backupsDir, kv, db } = this.options;
    const snapshots = await restic.snapshots();
    db.transaction(() => {
      db.prepare('DELETE FROM backups').run();
      for (const snapshot of snapshots) {
        const backup = fromSnapshot(snapshot);
        if (backup) this.insert(backup);
      }
    })();
    const disk = await statfs(backupsDir);
    kv.set('backupStorage', { repositoryBytes: await restic.sizeBytes(), freeBytes: disk.bavail * disk.bsize, measuredAt: Date.now() } satisfies BackupStorage);
  }

  private insert(backup: Backup & { serverId: string; serverName: string }): void {
    this.options.db
      .prepare(
        `INSERT OR REPLACE INTO backups (id, server_id, server_name, created_at, reason, note, added_bytes, total_bytes, mc_version)
         VALUES (@id, @serverId, @serverName, @createdAt, @reason, @note, @addedBytes, @totalBytes, @mcVersion)`,
      )
      .run(backup);
  }
}

/** The tags hold everything, so the list survives the loss of the database. */
function fromSnapshot(snapshot: ResticSnapshot): (Backup & { serverId: string; serverName: string }) | null {
  const tag = (name: string): string | null => {
    const value = snapshot.tags.find((entry) => entry.startsWith(`${name}:`))?.slice(name.length + 1);
    if (value === undefined) return null;
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  };
  const serverId = tag('server');
  if (serverId === null) return null;
  const { id, createdAt, addedBytes, totalBytes } = snapshot;
  const reason = Reasons.safeParse(tag('reason'));
  return { id, createdAt, addedBytes, totalBytes, serverId, serverName: tag('name') ?? serverId, reason: reason.success ? reason.data : 'manual', note: tag('note') ?? '', mcVersion: tag('mc') };
}

/** Changes whenever any backed up file is added, removed or written. */
export async function fingerprintOf(dir: string): Promise<string> {
  const lines: string[] = [];
  const walk = async (relative: string): Promise<void> => {
    const entries = await readdir(path.join(dir, relative), { withFileTypes: true });
    for (const entry of entries) {
      const name = relative === '' ? entry.name : `${relative}/${entry.name}`;
      if (relative === '' && NOT_BACKED_UP.includes(name)) continue;
      if (entry.isDirectory()) {
        await walk(name);
      } else {
        const info = await stat(path.join(dir, name)).catch(() => null);
        lines.push(`${name}\0${info?.size}\0${info?.mtimeMs}`);
      }
    }
  };
  await walk('');
  return createHash('sha256').update(lines.sort().join('\n')).digest('hex');
}
