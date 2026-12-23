import { readdir } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import type { Detection, ImportBody, ImportFolder } from '../shared/api.ts';
import { detectFolder, inspectJar, isServerFolder } from './detect.ts';
import { badRequest, conflict, notFound } from './errors.ts';
import { parseJvmArgs, setUserJvmExtra, setUserJvmMemory, USER_JVM_ARGS, type Launch } from './launch.ts';
import { readTextIfExists, writeFileAtomic } from './fs-utils.ts';
import { addOnPorts, type Ports } from './ports.ts';
import { writeProperties } from './properties.ts';
import type { Scheduler } from './scheduler.ts';
import type { Servers } from './servers.ts';
import type { ServerRecord, ServerStore } from './store.ts';

const FOLDER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const RENAME = 'Rename the folder: use only letters, numbers, dashes, dots and underscores.';

/** Takes over folders that are already in /servers, for example copied from another manager. */
export class Importer {
  private readonly store: ServerStore;
  private readonly servers: Servers;
  private readonly ports: Ports;
  private readonly scheduler: Scheduler;

  constructor(store: ServerStore, servers: Servers, ports: Ports, scheduler: Scheduler) {
    this.store = store;
    this.servers = servers;
    this.ports = ports;
    this.scheduler = scheduler;
  }

  async folders(): Promise<ImportFolder[]> {
    const known = new Set(this.store.list().map((server) => server.id.toLowerCase()));
    const entries = await readdir(this.store.serversDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !known.has(entry.name.toLowerCase()))
      .map((entry) => ({ folder: entry.name, problem: FOLDER_NAME.test(entry.name) ? null : RENAME }))
      .sort((a, b) => a.folder.localeCompare(b.folder, 'en', { numeric: true }));
  }

  private async folder(name: string): Promise<string> {
    const found = (await this.folders()).find((entry) => entry.folder === name);
    if (!found) throw notFound('That folder does not exist or already belongs to a server.');
    if (found.problem) throw badRequest(found.problem);
    const dir = this.store.dir(name);
    if (!(await isServerFolder(dir))) throw notFound('That folder does not exist.');
    return dir;
  }

  /** Whether the server can keep the port from its files, and if not, which one it gets. */
  private async choosePort(wanted: number | null, alsoTaken: number[]): Promise<{ port: number; note: string | null }> {
    if (wanted === null) return { port: await this.ports.requireFree(alsoTaken), note: null };
    try {
      await this.ports.assertAvailable(wanted, null);
      return { port: wanted, note: null };
    } catch (error) {
      const port = await this.ports.requireFree(alsoTaken);
      return { port, note: `${(error as Error).message.replace(/ (?:Pick another one|Use one from .*|Unblock it .*)\.$/, '')} The server gets ${port} instead.` };
    }
  }

  async detect(folder: string): Promise<Detection> {
    const dir = await this.folder(folder);
    const info = await detectFolder(dir);
    const addOns = (await addOnPorts(dir)).map((entry) => entry.port);
    const { port, note } = await this.choosePort(info.port, addOns);
    const { totalMb } = this.servers.hostMemory();
    if (info.memoryMb > totalMb) info.warnings.push('The server is set to use more memory than this machine has.');
    return {
      folder,
      name: folder,
      software: info.software,
      mcVersion: info.mcVersion,
      loaderVersion: info.loaderVersion,
      java: info.java,
      memoryMb: Math.max(512, Math.min(info.memoryMb, totalMb)),
      memorySource: info.memorySource,
      jvmArgs: info.jvmArgs,
      jars: info.jars,
      jar: info.launch?.kind === 'jar' ? info.launch.jar : null,
      port,
      portInFolder: info.port,
      portNote: note,
      eulaAccepted: info.eulaAccepted,
      warnings: info.warnings,
    };
  }

  /** Nothing is moved or rewritten, except a port that is taken, the memory, and the EULA after consent. */
  async import(body: z.output<typeof ImportBody>): Promise<ServerRecord> {
    const dir = await this.folder(body.folder);
    const info = await detectFolder(dir);
    if (this.store.list().some((server) => server.name.toLowerCase() === body.name.toLowerCase())) {
      throw conflict(`Another server is already called ${body.name}.`, 'name-taken');
    }
    if (!info.eulaAccepted && !body.acceptEula) throw badRequest('Accept the Minecraft EULA to continue.', 'eula');
    if (body.memoryMb > this.servers.hostMemory().totalMb) throw badRequest('The machine does not have that much memory.');
    parseJvmArgs(body.jvmArgs);
    await this.ports.assertAvailable(body.port, null);

    let launch: Launch;
    let { software, mcVersion, loaderVersion } = info;
    if (info.launch?.kind === 'args') {
      launch = info.launch;
    } else {
      const jar = body.jar ?? (info.launch?.kind === 'jar' ? info.launch.jar : null);
      if (jar === null || !(await readdir(dir)).includes(jar) || !jar.toLowerCase().endsWith('.jar')) {
        throw badRequest('Pick the file that starts the server.', 'no-jar');
      }
      launch = { kind: 'jar', jar };
      const chosen = await inspectJar(dir, jar);
      if (chosen) {
        software = chosen.software;
        mcVersion = chosen.mcVersion ?? mcVersion;
        loaderVersion = chosen.loaderVersion ?? loaderVersion;
      }
    }

    if (info.port !== body.port) await writeProperties(dir, { 'server-port': String(body.port) });
    if (launch.kind === 'args') {
      const file = path.join(dir, USER_JVM_ARGS);
      const content = (await readTextIfExists(file)) ?? '';
      let changed = info.memorySource === 'file' && info.memoryMb === body.memoryMb ? content : setUserJvmMemory(content, body.memoryMb);
      if (body.jvmArgs.trim() !== info.jvmArgs) changed = setUserJvmExtra(changed, body.jvmArgs.trim());
      if (changed !== content) await writeFileAtomic(file, changed);
    }

    const record: ServerRecord = {
      id: body.folder,
      name: body.name,
      software,
      mcVersion: body.mcVersion || mcVersion,
      loaderVersion,
      java: body.java,
      memoryMb: body.memoryMb,
      launch,
      jvmArgs: launch.kind === 'jar' ? body.jvmArgs.trim() : '',
      playerAddress: body.playerAddress,
      pendingProperties: {},
      needsRestart: false,
      lastStartedAt: null,
      backupError: null,
      lastBackupAt: null,
      backupCheckedAt: null,
      backupUnchanged: false,
      backupFingerprint: null,
      createdAt: Date.now(),
    };
    this.store.add(record, [{ port: body.port, purpose: 'game', label: 'Game' }]);
    // Ports of add-ons are written down as well, so no other server gets them.
    for (const addOn of await addOnPorts(dir)) {
      const isFree = this.ports.inRange(addOn.port) && !this.store.ports().some((entry) => entry.port === addOn.port);
      if (isFree) this.store.addPort(record.id, { port: addOn.port, purpose: addOn.purpose, label: addOn.label });
    }
    if (body.acceptEula) await this.servers.acceptEula(record.id);
    this.scheduler.addDefaultBackup(record.id);
    this.servers.touch();
    return record;
  }
}
