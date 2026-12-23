import { mkdir, readdir, rename, rm, statfs } from 'node:fs/promises';
import path from 'node:path';
import type { Backups } from './backups.ts';
import { formatSize, NOT_BACKED_UP } from './backups.ts';
import { detectFolder } from './detect.ts';
import { ApiError, badRequest, conflict, errorMessage, notFound } from './errors.ts';
import { exists, isInside } from './fs-utils.ts';
import type { InterruptedJob, JobHandle, Jobs } from './jobs.ts';
import { parseProperties, readProperties } from './properties.ts';
import type { Restic } from './restic.ts';
import type { Servers } from './servers.ts';
import type { ServerRecord, ServerStore } from './store.ts';
import type { SupervisorClient } from './supervisor-client.ts';

const FOLDER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Folders of this module start with a dot, so they are never offered for import. */
const TEMPORARY = /^\.(?:restore|old|deleted)-/;
const WORLD_SUFFIXES = ['', '_nether', '_the_end'];
const SPARE_BYTES = 512 * 1024 * 1024;

type Scope = 'server' | 'world';

/** What has to be known to finish a restore that was cut off. */
interface RestoreState extends Record<string, unknown> {
  scope: Scope;
  wasUp: boolean;
  /** From this moment the files are complete, and an interrupted restore is finished instead of thrown away. */
  swapping: boolean;
  worlds: string[];
  restored: string[];
}

interface Options {
  store: ServerStore;
  servers: Servers;
  jobs: Jobs;
  backups: Backups;
  restic: Restic;
  supervisor: SupervisorClient;
  log: (message: string) => void;
}

/** Everything that replaces or removes the files of a whole server. */
export class Restores {
  private readonly options: Options;

  constructor(options: Options) {
    this.options = options;
  }

  private temporary(kind: 'restore' | 'old' | 'deleted', serverId: string): string {
    return path.join(this.options.store.serversDir, `.${kind}-${serverId}`);
  }

  // Restoring

  restore(serverId: string, backupId: string, scope: Scope): string {
    const { store, jobs, backups } = this.options;
    const record = store.get(serverId);
    const backup = backups.find(serverId, backupId);
    const job = jobs.start({ serverId, serverName: record.name, kind: 'restore', title: 'Restoring a backup' }, (handle) =>
      backups.exclusive(handle, () => this.work(record, backup.id, backup.totalBytes, scope, handle)),
    );
    return job.id;
  }

  private async work(record: ServerRecord, backupId: string, totalBytes: number, scope: Scope, job: JobHandle): Promise<string> {
    const { store, servers, backups, restic, log } = this.options;
    const { id } = record;
    const dir = store.dir(id);
    const staging = this.temporary('restore', id);
    await backups.openRepository(job);
    await this.assertSpace(totalBytes);

    const state: RestoreState = { scope, wasUp: servers.isUp(id), swapping: false, worlds: [], restored: [] };
    job.remember(state);
    try {
      if (state.wasUp) job.update('Stopping the server…');
      await servers.stopAndWait(id);
      await backups.backUp(id, 'before-restore', '', job);
      job.update('Restoring…', 0);
      await rm(staging, { recursive: true, force: true });
      await rm(this.temporary('old', id), { recursive: true, force: true });
      const progress = (fraction: number) => job.update('Restoring…', fraction);
      if (scope === 'server') {
        await restic.restore(backupId, '/', staging, progress);
      } else {
        const { worlds, restored } = await this.restoreWorlds(backupId, dir, staging, progress);
        Object.assign(state, { worlds, restored });
      }
      state.swapping = true;
      job.remember(state);
      await this.swap(id, state);
    } catch (error) {
      if (state.swapping) await this.undoSwap(id, state).catch((reason: unknown) => log(`Could not put the files of ${id} back: ${errorMessage(reason)}`));
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      await this.startAgain(id, state, job);
      throw error;
    }
    // A copy of the old files is in the backup made right before. What can not be removed now is removed after the next start.
    for (const folder of [staging, this.temporary('old', id)]) {
      await rm(folder, { recursive: true, force: true }).catch((error: unknown) => log(`Could not remove ${folder}: ${errorMessage(error)}`));
    }
    const problem = await this.startAgain(id, state, job);
    await backups.refresh().catch((error: unknown) => log(`Reading the list of backups failed: ${errorMessage(error)}`));
    return problem === null ? 'Restored.' : `Restored, but the server did not start. ${problem}`;
  }

  private async assertSpace(bytes: number): Promise<void> {
    const disk = await statfs(this.options.store.serversDir);
    const free = disk.bavail * disk.bsize;
    if (free < bytes + SPARE_BYTES) {
      throw conflict(`The restored files need ${formatSize(bytes)} but only ${formatSize(free)} is free. Nothing was changed.`, 'no-space');
    }
  }

  /** The world of the backup takes the place of the current one, even when it had another name. */
  private async restoreWorlds(backupId: string, dir: string, staging: string, onProgress: (fraction: number) => void) {
    const { restic } = this.options;
    const properties = await restic.readFile(backupId, '/server.properties');
    const from = worldName(properties === null ? {} : parseProperties(properties), dir);
    const to = worldName(await readProperties(dir), dir);
    const restored: string[] = [];
    for (const suffix of WORLD_SUFFIXES) {
      const target = path.join(staging, to + suffix);
      await mkdir(path.dirname(target), { recursive: true });
      if (await restic.restoreIfPresent(backupId, `/${from}${suffix}`, target, onProgress)) restored.push(to + suffix);
    }
    if (!restored.includes(to)) throw notFound(`This backup has no world called ${from}. Restore the whole server instead.`);
    return { worlds: WORLD_SUFFIXES.map((suffix) => to + suffix), restored };
  }

  /** Only renames, so it takes a moment. Every step can be repeated after an interruption. */
  private async swap(id: string, state: RestoreState): Promise<void> {
    const { store } = this.options;
    const dir = store.dir(id);
    const staging = this.temporary('restore', id);
    const old = this.temporary('old', id);
    if (state.scope === 'server') {
      if (await exists(staging)) {
        if (await exists(dir)) await rename(dir, old);
        await rename(staging, dir);
      }
      for (const name of NOT_BACKED_UP) {
        if ((await exists(path.join(old, name))) && !(await exists(path.join(dir, name)))) await rename(path.join(old, name), path.join(dir, name));
      }
      await this.readAgain(id);
    } else {
      for (const name of state.worlds) {
        const isStaged = await exists(path.join(staging, name));
        const isFinished = state.restored.includes(name) && !isStaged;
        if (!isFinished && (await exists(path.join(dir, name)))) {
          await mkdir(path.dirname(path.join(old, name)), { recursive: true });
          await rename(path.join(dir, name), path.join(old, name));
        }
        if (isStaged) await rename(path.join(staging, name), path.join(dir, name));
      }
    }
  }

  /** When the disk refuses a rename halfway, the server keeps the files it had. */
  private async undoSwap(id: string, state: RestoreState): Promise<void> {
    const dir = this.options.store.dir(id);
    const staging = this.temporary('restore', id);
    const old = this.temporary('old', id);
    if (state.scope === 'server') {
      if (!(await exists(dir)) && (await exists(old))) await rename(old, dir);
      return;
    }
    for (const name of state.worlds) {
      const isFinished = state.restored.includes(name) && !(await exists(path.join(staging, name)));
      if (isFinished) await rm(path.join(dir, name), { recursive: true, force: true });
      if (await exists(path.join(old, name))) await rename(path.join(old, name), path.join(dir, name));
    }
  }

  /** An older backup may hold another version of the game. The port, memory and name stay as they are set now. */
  private async readAgain(id: string): Promise<void> {
    const { store } = this.options;
    const record = store.get(id);
    const info = await detectFolder(store.dir(id));
    const main = record.launch.kind === 'jar' ? record.launch.jar : record.launch.argsFile;
    const launch = (await exists(path.join(store.dir(id), main))) ? undefined : (info.launch ?? undefined);
    const known = info.software === 'unknown' ? {} : { software: info.software, loaderVersion: info.loaderVersion };
    const otherGame = info.mcVersion !== null && info.mcVersion !== record.mcVersion;
    store.update(id, {
      ...known,
      ...(launch ? { launch } : {}),
      ...(otherGame ? { mcVersion: info.mcVersion } : {}),
      ...(otherGame && info.requiredJava !== null ? { java: info.java } : {}),
      pendingProperties: {},
      needsRestart: false,
    });
  }

  /** Returns what went wrong, or null. */
  private async startAgain(id: string, state: RestoreState, job?: JobHandle): Promise<string | null> {
    const { servers, log } = this.options;
    if (!state.wasUp || servers.isUp(id)) return null;
    try {
      job?.update('Starting the server…');
      await servers.launch(id, {}, job);
      return null;
    } catch (error) {
      log(`Could not start ${id} after a restore: ${errorMessage(error)}`);
      return errorMessage(error);
    }
  }

  // Deleting

  delete(serverId: string, confirmName: string): string {
    const { store, servers, jobs, backups, supervisor } = this.options;
    const record = store.get(serverId);
    if (confirmName !== record.name) throw badRequest('The name does not match.', 'name-mismatch');
    const dir = store.dir(serverId);
    const job = jobs.start({ serverId, serverName: record.name, kind: 'delete', title: 'Deleting the server' }, async (handle) => {
      const state: RestoreState = { scope: 'server', wasUp: servers.isUp(serverId), swapping: false, worlds: [], restored: [] };
      handle.remember(state);
      const trash = this.temporary('deleted', serverId);
      try {
        if (state.wasUp) handle.update('Stopping the server…');
        await servers.stopAndWait(serverId);
        if (await exists(dir)) {
          await backups.exclusive(handle, async () => {
            await backups.backUp(serverId, 'before-delete', '', handle);
            await backups.refresh();
          });
          handle.update('Deleting the files…');
          await rm(trash, { recursive: true, force: true });
          await rename(dir, trash);
        }
      } catch (error) {
        await this.startAgain(serverId, state, handle);
        throw error;
      }
      await supervisor.call('stop', { id: serverId, forget: true });
      store.remove(serverId);
      servers.touch();
      await rm(trash, { recursive: true, force: true });
    });
    return job.id;
  }

  /** Puts the folder of a deleted server back. Import then turns it into a server again. */
  recover(backupId: string, serverId: string): string {
    const { store, jobs, backups, restic } = this.options;
    if (!FOLDER_NAME.test(serverId)) throw badRequest('The name of that folder can not be used.');
    if (store.find(serverId)) throw conflict('That server still exists. Restore the backup in its Backups tab.', 'server-exists');
    const backup = backups.find(serverId, backupId);
    const job = jobs.start({ serverId: null, kind: 'recover', title: `Restoring the folder ${serverId}` }, (handle) =>
      backups.exclusive(handle, async () => {
        const dir = store.dir(serverId);
        const staging = this.temporary('restore', serverId);
        if (await exists(dir)) throw conflict(`The folder ${serverId} already exists.`, 'folder-exists');
        await backups.openRepository(handle);
        await this.assertSpace(backup.totalBytes);
        try {
          await rm(staging, { recursive: true, force: true });
          await restic.restore(backup.id, '/', staging, (fraction) => handle.update('Restoring…', fraction));
          await rename(staging, dir);
        } finally {
          await rm(staging, { recursive: true, force: true });
        }
        return `The folder ${serverId} is back. Import it to use it again.`;
      }),
    );
    return job.id;
  }

  // After a restart of the web process

  /** Finishes or undoes what was cut off. Runs before anybody can start new work. */
  async cleanUp(interrupted: InterruptedJob[]): Promise<void> {
    const { store, servers, backups, log } = this.options;
    for (const job of interrupted) {
      log(`"${job.title}" was interrupted${job.serverId ? ` (${job.serverId})` : ''}.`);
      const record = job.serverId === null ? null : store.find(job.serverId);
      if (!record) continue;
      try {
        if (job.kind === 'backup') {
          if (job.data['savingOff']) await backups.savingOn(record.id);
          store.update(record.id, { backupError: 'The last backup was interrupted by a restart of the application.' });
        } else if (job.kind === 'restore' || job.kind === 'delete') {
          if (!('wasUp' in job.data)) continue;
          const state = job.data as RestoreState;
          if (state.swapping) await this.swap(record.id, state);
          const trash = this.temporary('deleted', record.id);
          if (job.kind === 'delete' && (await exists(trash)) && !(await exists(store.dir(record.id)))) await rename(trash, store.dir(record.id));
          await this.startAgain(record.id, state);
        }
      } catch (error) {
        log(`Cleaning up after "${job.title}" of ${record.id} failed: ${errorMessage(error)}`);
      }
    }
    for (const name of await readdir(store.serversDir).catch(() => [])) {
      if (!TEMPORARY.test(name)) continue;
      const id = name.replace(TEMPORARY, '');
      // The only copy of a server is never thrown away, even when it is not clear what happened.
      if (!name.startsWith('.restore-') && store.find(id) && !(await exists(store.dir(id)))) {
        await rename(path.join(store.serversDir, name), store.dir(id));
        continue;
      }
      await rm(path.join(store.serversDir, name), { recursive: true, force: true }).catch((error: unknown) => log(`Could not remove ${name}: ${errorMessage(error)}`));
    }
  }
}

function worldName(properties: Record<string, string>, dir: string): string {
  const name = path.posix.normalize((properties['level-name'] || 'world').replaceAll('\\', '/')).replace(/\/$/, '');
  if (path.posix.isAbsolute(name) || name === '.' || !isInside(dir, path.join(dir, name))) {
    throw new ApiError(409, 'world-outside', 'The world is not inside the server folder, so it can not be restored on its own.');
  }
  return name;
}
