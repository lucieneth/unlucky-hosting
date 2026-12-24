import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import type { NewServerBody, NewServerDefaults } from '../shared/api.ts';
import type { Db } from './db.ts';
import { badRequest, conflict, errorMessage } from './errors.ts';
import { writeFileAtomic } from './fs-utils.ts';
import type { Installer } from './installer.ts';
import type { InterruptedJob, JobHandle, Jobs } from './jobs.ts';
import type { Ports } from './ports.ts';
import { writeProperties } from './properties.ts';
import type { Scheduler } from './scheduler.ts';
import { EULA_TEXT, type Servers } from './servers.ts';
import type { SoftwareSources } from './software.ts';
import { watchStart } from './start-check.ts';
import { NEW_SERVER, type ServerStore } from './store.ts';
import type { SupervisorClient } from './supervisor-client.ts';

const STAGING = '.install-';
const DEFAULT_MEMORY_MB = 4096;

interface Options {
  db: Db;
  store: ServerStore;
  servers: Servers;
  ports: Ports;
  scheduler: Scheduler;
  supervisor: SupervisorClient;
  jobs: Jobs;
  sources: SoftwareSources;
  installer: Installer;
  log: (message: string) => void;
}

/** Installs a new server next to the others. A failed installation leaves nothing behind. */
export class NewServers {
  private readonly options: Options;

  constructor(options: Options) {
    this.options = options;
  }

  async defaults(): Promise<NewServerDefaults> {
    const { totalMb } = this.options.servers.hostMemory();
    return { memoryMb: Math.min(DEFAULT_MEMORY_MB, totalMb), port: await this.options.ports.lowestFree() };
  }

  private async assertPossible(body: z.output<typeof NewServerBody>): Promise<void> {
    const { store, servers, ports } = this.options;
    if (store.list().some((server) => server.name.toLowerCase() === body.name.toLowerCase())) {
      throw conflict(`Another server is already called ${body.name}.`, 'name-taken');
    }
    if (body.memoryMb > servers.hostMemory().totalMb) throw badRequest('The machine does not have that much memory.');
    await ports.assertAvailable(body.port, null);
  }

  /** The folder is named after the server. A deleted server keeps its name, because its backups belong to it. */
  private async folderFor(name: string): Promise<string> {
    const { db, store } = this.options;
    const taken = new Set([
      ...(await readdir(store.serversDir)),
      ...store.list().map((server) => server.id),
      ...(db.prepare('SELECT DISTINCT server_id FROM backups').pluck().all() as string[]),
    ].map((folder) => folder.toLowerCase()));
    const plain = name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'server';
    for (let number = 1; ; number++) {
      const folder = number === 1 ? plain : `${plain}-${number}`;
      if (!taken.has(folder)) return folder;
    }
  }

  /** Returns the id of the future server and the job that installs it. */
  async create(body: z.output<typeof NewServerBody>): Promise<{ serverId: string; jobId: string }> {
    const { jobs, sources } = this.options;
    if (!body.acceptEula) throw badRequest('Accept the Minecraft EULA to continue.', 'eula');
    await this.assertPossible(body);
    const build = await sources.build(body.software, body.mcVersion);
    const serverId = await this.folderFor(body.name);
    // One at a time and not together with an update of this application, which would cut it off.
    const job = jobs.start({ serverId: null, kind: 'install', title: `Installing ${body.name}` }, (handle) => this.install(serverId, body, build, handle));
    return { serverId, jobId: job.id };
  }

  private async install(id: string, body: z.output<typeof NewServerBody>, build: Awaited<ReturnType<SoftwareSources['build']>>, job: JobHandle): Promise<string> {
    const { store, servers, scheduler, supervisor, installer } = this.options;
    const staging = path.join(store.serversDir, `${STAGING}${id}`);
    const dir = store.dir(id);
    try {
      await rm(staging, { recursive: true, force: true });
      await mkdir(staging);
      const launch = await installer.install(build, staging, job);
      await writeFileAtomic(path.join(staging, 'eula.txt'), EULA_TEXT);
      await writeProperties(staging, { 'server-port': String(body.port), motd: body.name });
      // Downloading takes a while. The name or the port may be gone by now.
      await this.assertPossible(body);
      job.remember({ folder: id });
      await rename(staging, dir);
      store.add(
        {
          ...NEW_SERVER,
          id,
          name: body.name,
          software: build.software,
          mcVersion: build.mcVersion,
          loaderVersion: build.loaderVersion,
          java: build.java,
          memoryMb: body.memoryMb,
          launch,
          jvmArgs: '',
          playerAddress: '',
          createdAt: Date.now(),
        },
        [{ port: body.port, purpose: 'game', label: 'Game' }],
      );
    } catch (error) {
      await this.removeFiles(staging, ...(store.find(id) ? [] : [dir]));
      throw error;
    }
    scheduler.addDefaults(id);
    servers.touch();

    job.update('Starting the server for the first time…');
    try {
      await servers.launch(id, {}, job);
    } catch (error) {
      return `${body.name} is installed, but it was not started. ${errorMessage(error)}`;
    }
    const result = await watchStart(servers, supervisor, id);
    if (result.ok) return `${body.name} is ready.`;
    // Still starting, or stopped by someone. Only a server that cannot run at all is removed again.
    if (servers.isUp(id) || !result.crashed || !store.find(id)) return `${body.name} is installed. ${result.reason}`;
    await supervisor.call('stop', { id, forget: true });
    store.remove(id);
    servers.touch();
    await this.removeFiles(dir);
    throw conflict(`The new server did not start, so it was removed again. ${result.reason}`, 'first-start');
  }

  private async removeFiles(...paths: string[]): Promise<void> {
    for (const file of paths) {
      await rm(file, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch((error: unknown) => this.options.log(`Could not remove ${file}: ${errorMessage(error)}`));
    }
  }

  /** Removes what an installation left when the application was restarted in the middle of it. */
  async cleanUp(interrupted: InterruptedJob[]): Promise<void> {
    const { store } = this.options;
    for (const job of interrupted) {
      const folder = job.data['folder'];
      if (job.kind === 'install' && typeof folder === 'string' && !store.find(folder)) await this.removeFiles(store.dir(folder));
    }
    const names = await readdir(store.serversDir).catch(() => []);
    await this.removeFiles(...names.filter((name) => name.startsWith(STAGING)).map((name) => path.join(store.serversDir, name)));
  }
}
