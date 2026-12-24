import path from 'node:path';
import type { JavaVersion, ServerPort, ServerSettings, SleepAfter, WhoCanWake } from '../shared/api.ts';
import { ApiError, badRequest, conflict } from './errors.ts';
import { readTextIfExists, writeFileAtomic } from './fs-utils.ts';
import { recommendedJava } from './java.ts';
import { parseJvmArgs, readUserJvmArgs, setUserJvmExtra, USER_JVM_ARGS } from './launch.ts';
import type { Ports } from './ports.ts';
import { readProperties, writeProperties } from './properties.ts';
import { ICON_FILE, type Servers } from './servers.ts';
import type { ServerRecord, ServerStore } from './store.ts';

const ICON_SIZE = 64;
export const MAX_ICON_BYTES = 256 * 1024;
const PNG_START = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface General {
  name?: string | undefined;
  playerAddress?: string | undefined;
  properties?: Record<string, string> | undefined;
}

interface Performance {
  memoryMb?: number | undefined;
  java?: JavaVersion | undefined;
  jvmArgs?: string | undefined;
}

interface Sleeping {
  sleepAfter?: SleepAfter | undefined;
  sleepWake?: WhoCanWake | undefined;
}

export class SettingsEditor {
  private readonly store: ServerStore;
  private readonly servers: Servers;
  private readonly ports: Ports;

  constructor(store: ServerStore, servers: Servers, ports: Ports) {
    this.store = store;
    this.servers = servers;
    this.ports = ports;
  }

  private async jvmArgs(record: ServerRecord): Promise<string> {
    if (record.launch.kind === 'jar') return record.jvmArgs;
    return readUserJvmArgs((await readTextIfExists(path.join(this.store.dir(record.id), USER_JVM_ARGS))) ?? '').extra;
  }

  /** Returns the names of what really changed. A server that sleeps already stays asleep until somebody wakes it up. */
  setSleep(id: string, wanted: Sleeping): string[] {
    const record = this.store.get(id);
    const changed: string[] = [];
    if (wanted.sleepAfter !== undefined && wanted.sleepAfter !== record.sleepAfter) changed.push('Sleep when empty');
    if (wanted.sleepWake !== undefined && wanted.sleepWake !== record.sleepWake) changed.push('Who can wake it up');
    if (changed.length === 0) return changed;
    this.store.update(id, { sleepAfter: wanted.sleepAfter, sleepWake: wanted.sleepWake });
    this.servers.touch();
    return changed;
  }

  async view(id: string): Promise<ServerSettings> {
    const record = this.store.get(id);
    const properties = { ...(await readProperties(this.store.dir(id))), ...record.pendingProperties };
    return {
      name: record.name,
      playerAddress: record.playerAddress,
      properties,
      pendingRestart: this.servers.isUp(id) ? Object.keys(record.pendingProperties) : [],
      performance: {
        memoryMb: record.memoryMb,
        maxMemoryMb: Math.max(record.memoryMb, this.servers.hostMemory().totalMb),
        java: record.java,
        recommendedJava: recommendedJava(record.mcVersion),
        jvmArgs: await this.jvmArgs(record),
        sleepAfter: record.sleepAfter as SleepAfter,
        sleepWake: record.sleepWake,
        sleepProblem: record.sleepAfter > 0 && properties['enable-status'] === 'false' ? 'The server hides how many players are online (enable-status is off), so it never falls asleep.' : null,
      },
      ports: this.store.ports(id).map(({ port, purpose, label }) => ({ port, purpose, label })),
    };
  }

  /** Returns the names of what really changed. */
  async setGeneral(id: string, changes: General): Promise<string[]> {
    const record = this.store.get(id);
    const changed: string[] = [];
    if (changes.name !== undefined && changes.name !== record.name) {
      if (this.store.list().some((other) => other.id !== id && other.name.toLowerCase() === changes.name!.toLowerCase())) {
        throw conflict(`Another server is already called ${changes.name}.`, 'name-taken');
      }
      changed.push('name');
    }
    if (changes.playerAddress !== undefined && changes.playerAddress !== record.playerAddress) changed.push('player address');

    const dir = this.store.dir(id);
    const current = { ...(await readProperties(dir)), ...record.pendingProperties };
    const properties = Object.entries(changes.properties ?? {}).filter(([key, value]) => (current[key] ?? '') !== value);
    if (properties.some(([key]) => key === 'server-port')) {
      throw badRequest('The port can only be changed by an admin in Settings → Network.', 'port');
    }
    if (properties.length > 0) {
      await writeProperties(dir, Object.fromEntries(properties));
      changed.push(...properties.map(([key]) => key));
    }

    this.store.update(id, { name: changes.name, playerAddress: changes.playerAddress } as Partial<ServerRecord>);
    if (properties.length > 0 && this.servers.isUp(id)) {
      const waiting = { ...record.pendingProperties, ...Object.fromEntries(properties) };
      // The whitelist can be switched while the server runs, everything else waits for a restart.
      if ('white-list' in Object.fromEntries(properties) && this.servers.process(id)?.state === 'running') {
        await this.servers.command(id, `whitelist ${waiting['white-list'] === 'true' ? 'on' : 'off'}`);
        delete waiting['white-list'];
      }
      if (Object.keys(waiting).length > 0) this.store.update(id, { pendingProperties: waiting, needsRestart: true });
    }
    if (changed.length > 0) this.servers.touch();
    return changed;
  }

  async setPerformance(id: string, changes: Performance): Promise<string[]> {
    const record = this.store.get(id);
    const { totalMb } = this.servers.hostMemory();
    if (changes.memoryMb !== undefined && changes.memoryMb > totalMb) throw badRequest('The machine does not have that much memory.');
    const changed: string[] = [];
    if (changes.memoryMb !== undefined && changes.memoryMb !== record.memoryMb) changed.push(`memory ${changes.memoryMb} MB`);
    if (changes.java !== undefined && changes.java !== record.java) changed.push(`Java ${changes.java}`);
    const args = changes.jvmArgs?.trim();
    if (args !== undefined && args !== (await this.jvmArgs(record))) {
      parseJvmArgs(args);
      changed.push('Java arguments');
      if (record.launch.kind === 'args') {
        const file = path.join(this.store.dir(id), USER_JVM_ARGS);
        await writeFileAtomic(file, setUserJvmExtra((await readTextIfExists(file)) ?? '', args));
      } else {
        this.store.update(id, { jvmArgs: args });
      }
    }
    if (changed.length === 0) return changed;
    const update: Partial<ServerRecord> = { needsRestart: this.servers.isUp(id) || record.needsRestart };
    if (changes.memoryMb !== undefined) update.memoryMb = changes.memoryMb;
    if (changes.java !== undefined) update.java = changes.java;
    this.store.update(id, update);
    this.servers.touch();
    return changed;
  }

  async setMainPort(id: string, port: number): Promise<number | null> {
    const from = this.store.gamePort(id);
    if (from === port) return from;
    const own = this.store.ports(id).find((entry) => entry.port === port);
    if (own) throw conflict(`Port ${port} is already used by this server for ${own.label}.`, 'port-taken');
    await this.ports.assertAvailable(port, id);
    if (from === null) this.store.addPort(id, { port, purpose: 'game', label: 'Game' });
    else this.store.changePort(id, from, port);
    await writeProperties(this.store.dir(id), { 'server-port': String(port) });
    if (this.servers.isUp(id)) this.store.update(id, { needsRestart: true });
    this.servers.touch();
    return from;
  }

  async addPort(id: string, port: number | undefined, purpose: ServerPort['purpose'], label: string): Promise<ServerPort> {
    const chosen = port ?? (await this.ports.requireFree());
    if (port !== undefined) await this.ports.assertAvailable(port, id);
    this.store.addPort(id, { port: chosen, purpose, label });
    return { port: chosen, purpose, label };
  }

  /** Browsers resize the picture first, so anything else than a 64×64 PNG is a mistake. */
  async setIcon(id: string, image: Buffer): Promise<void> {
    const isPng = image.length > 24 && image.subarray(0, 8).equals(PNG_START) && image.toString('latin1', 12, 16) === 'IHDR';
    if (!isPng || image.readUInt32BE(16) !== ICON_SIZE || image.readUInt32BE(20) !== ICON_SIZE) {
      throw new ApiError(400, 'bad-icon', 'The icon has to be a PNG picture with 64 × 64 pixels.');
    }
    await writeFileAtomic(path.join(this.store.dir(id), ICON_FILE), image);
    this.servers.touch();
  }
}
