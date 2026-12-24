import { execFile } from 'node:child_process';
import { readdir, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { PortOverview, PortRow, ServerPort, UnreachablePort } from '../shared/api.ts';
import type { PortRange } from '../supervisor/config.ts';
import { badRequest, conflict } from './errors.ts';
import { readTextIfExists, writeFileAtomic } from './fs-utils.ts';
import { readProperties } from './properties.ts';
import type { ServerStore } from './store.ts';

const run = promisify(execFile);
export type Protocol = 'tcp' | 'udp';

export interface Listener {
  port: number;
  protocol: Protocol;
  loopback: boolean;
  /** Socket number on Linux, process id on Windows. */
  owner: number;
}

const LISTENING = { tcp: '0A', udp: '07' };
const LOOPBACK = /^(?:[0-9A-F]{6}7F|0{24}01000000|0{16}FFFF0000[0-9A-F]{6}7F)$/i;

/** Reads /proc/net/tcp, tcp6, udp or udp6. */
export function parseProcNet(content: string, protocol: Protocol): Listener[] {
  const listeners: Listener[] = [];
  for (const line of content.split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields[3] !== LISTENING[protocol]) continue;
    const [address, port] = fields[1]!.split(':');
    listeners.push({ port: parseInt(port!, 16), protocol, loopback: LOOPBACK.test(address!), owner: Number(fields[9]) });
  }
  return listeners;
}

/** Reads the output of netstat -ano. */
export function parseNetstat(content: string): Listener[] {
  const listeners: Listener[] = [];
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*(TCP|UDP)\s+(\S+):(\d+)\s+(\S+)\s+(?:\S+\s+)?(\d+)\s*$/.exec(line);
    if (!match) continue;
    // The word for LISTENING is translated on some systems, the empty remote address is not.
    if (match[1] === 'TCP' && !/^(?:0\.0\.0\.0|\[::\]):0$/.test(match[4]!)) continue;
    const loopback = match[2]!.startsWith('127.') || match[2] === '[::1]';
    listeners.push({ port: Number(match[3]), protocol: match[1]!.toLowerCase() as Protocol, loopback, owner: Number(match[5]) });
  }
  return listeners;
}

async function readListeners(): Promise<Listener[]> {
  if (process.platform === 'win32') return parseNetstat((await run('netstat', ['-ano'], { windowsHide: true })).stdout);
  const tables = (['tcp', 'tcp6', 'udp', 'udp6'] as const).map(async (table) => {
    const content = await readFile(`/proc/net/${table}`, 'utf8').catch(() => '');
    return parseProcNet(content, table.slice(0, 3) as Protocol);
  });
  return (await Promise.all(tables)).flat();
}

async function socketsOf(pid: number): Promise<Set<number>> {
  if (process.platform === 'win32') return new Set([pid]);
  const dir = `/proc/${pid}/fd`;
  const links = await Promise.all((await readdir(dir).catch(() => [])).map((fd) => readlink(`${dir}/${fd}`).catch(() => '')));
  return new Set(links.map((link) => Number(/^socket:\[(\d+)\]$/.exec(link)?.[1])).filter((inode) => inode > 0));
}

interface KnownAddOn {
  label: string;
  purpose: ServerPort['purpose'];
  files: string[];
  pattern: RegExp;
}

/** Add-ons that open a port of their own. The pattern has to capture everything before the number, then the number. */
const KNOWN_ADD_ONS: KnownAddOn[] = [
  {
    label: 'BlueMap',
    purpose: 'map',
    files: ['config/bluemap/webserver.conf', 'plugins/BlueMap/webserver.conf'],
    pattern: /^(\s*port\s*[:=]\s*)(\d+)/m,
  },
  {
    label: 'Dynmap',
    purpose: 'map',
    files: ['dynmap/configuration.txt', 'plugins/dynmap/configuration.txt'],
    pattern: /^(\s*webserver-port\s*:\s*)(\d+)/m,
  },
  {
    label: 'squaremap',
    purpose: 'map',
    files: ['squaremap/config.yml', 'plugins/squaremap/config.yml'],
    pattern: /^(\s*internal-webserver:\s*\n(?:\s+(?!port:).*\n)*?\s+port:\s*)(\d+)/m,
  },
  {
    label: 'Simple Voice Chat',
    purpose: 'voice',
    files: ['config/voicechat/voicechat-server.properties', 'plugins/voicechat/voicechat-server.properties'],
    pattern: /^(\s*port\s*=\s*)(\d+)/m,
  },
];

export interface AddOnPort {
  label: string;
  purpose: ServerPort['purpose'];
  port: number;
  file: string | null;
}

/** Ports written in the settings of add-ons this application knows, and in server.properties. */
export async function addOnPorts(serverDir: string): Promise<AddOnPort[]> {
  const found: AddOnPort[] = [];
  for (const { label, purpose, files, pattern } of KNOWN_ADD_ONS) {
    for (const file of files) {
      const content = await readTextIfExists(path.join(serverDir, file)).catch(() => null);
      const port = Number(pattern.exec(content?.replace(/\r\n/g, '\n') ?? '')?.[2]);
      if (port > 0 && port <= 65535) found.push({ label, purpose, port, file });
    }
  }
  const properties = await readProperties(serverDir);
  if (properties['enable-rcon'] === 'true') found.push({ label: 'RCON', purpose: 'other', port: Number(properties['rcon.port'] ?? 25575), file: null });
  const query = Number(properties['query.port'] ?? 25565);
  if (properties['enable-query'] === 'true' && query !== Number(properties['server-port'])) {
    found.push({ label: 'Query', purpose: 'other', port: query, file: null });
  }
  return found;
}

/** Sockets a program opens for its own questions, such as looking up a name, are not services. */
const FIRST_EPHEMERAL_PORT = process.platform === 'win32' ? 49152 : 32768;

export interface RunningServer {
  serverId: string;
  pid: number;
}

export class Ports {
  private readonly store: ServerStore;
  private readonly range: PortRange;
  private readonly running: () => RunningServer[];
  private readonly sleepingAt: (port: number) => string | null;

  /** The ports of sleeping servers are held by the application itself. */
  constructor(store: ServerStore, range: PortRange, running: () => RunningServer[], sleepingAt: (port: number) => string | null) {
    this.store = store;
    this.range = range;
    this.running = running;
    this.sleepingAt = sleepingAt;
  }

  inRange(port: number): boolean {
    return port >= this.range.min && port <= this.range.max;
  }

  private async scan(): Promise<(Listener & { serverId: string | null })[]> {
    const [listeners, owners] = await Promise.all([
      readListeners(),
      Promise.all(this.running().map(async ({ serverId, pid }) => ({ serverId, sockets: await socketsOf(pid) }))),
    ]);
    return listeners.map((listener) => ({
      ...listener,
      serverId: owners.find(({ sockets }) => sockets.has(listener.owner))?.serverId ?? (listener.protocol === 'tcp' ? this.sleepingAt(listener.port) : null),
    }));
  }

  /** The lowest port nobody has, not even a stopped server. */
  async lowestFree(alsoTaken: number[] = []): Promise<number | null> {
    const taken = new Set([
      ...this.store.ports().map((entry) => entry.port),
      ...this.store.blockedPorts(),
      ...(await this.scan()).map((listener) => listener.port),
      ...alsoTaken,
    ]);
    for (let port = this.range.min; port <= this.range.max; port++) if (!taken.has(port)) return port;
    return null;
  }

  async requireFree(alsoTaken: number[] = []): Promise<number> {
    const port = await this.lowestFree(alsoTaken);
    if (port === null) {
      throw conflict(`Every port from ${this.range.min} to ${this.range.max} is taken. Free one in Settings → Ports or widen the range.`, 'no-port');
    }
    return port;
  }

  /** Throws with a reason when a server cannot have this port. */
  async assertAvailable(port: number, serverId: string | null): Promise<void> {
    if (!this.inRange(port)) {
      throw badRequest(`Port ${port} can't be reached from outside. Use one from ${this.range.min} to ${this.range.max}.`, 'port-out-of-range');
    }
    if (this.store.blockedPorts().includes(port)) throw conflict(`Port ${port} is blocked. Unblock it in Settings → Ports first.`, 'port-blocked');
    const owner = this.store.ports().find((entry) => entry.port === port);
    if (owner) throw conflict(`Port ${port} already belongs to ${this.store.get(owner.serverId).name}. Pick another one.`, 'port-taken');
    const listener = (await this.scan()).find((entry) => entry.port === port && entry.serverId !== serverId);
    if (listener) {
      const name = listener.serverId === null ? 'another program' : this.store.get(listener.serverId).name;
      throw conflict(`Port ${port} is in use by ${name}. Pick another one.`, 'port-in-use');
    }
  }

  /** Right before a start: the port of the server must really be free. Returns who has it. */
  async occupiedBy(serverId: string, port: number): Promise<{ serverId: string | null } | null> {
    const listener = (await this.scan()).find((entry) => entry.port === port && entry.protocol === 'tcp' && entry.serverId !== serverId);
    return listener ? { serverId: listener.serverId } : null;
  }

  async overview(): Promise<PortOverview> {
    const listeners = await this.scan();
    const registered = new Map(this.store.ports().map((entry) => [entry.port, entry]));
    const blocked = new Set(this.store.blockedPorts());
    const names = new Map(this.store.list().map((server) => [server.id, server.name]));
    const addOns = new Map<string, AddOnPort[]>();
    for (const { serverId } of this.running()) addOns.set(serverId, await addOnPorts(this.store.dir(serverId)));

    const ports: PortRow[] = [];
    for (let port = this.range.min; port <= this.range.max; port++) {
      const own = registered.get(port);
      const active = listeners.filter((listener) => listener.port === port);
      // When a different server took a reserved port, show who really has it.
      const user = active.find((listener) => listener.serverId !== null && listener.serverId !== own?.serverId) ?? active[0];
      const serverId = user?.serverId ?? own?.serverId ?? null;
      const unregistered = user !== undefined && user.serverId !== null && user.serverId !== own?.serverId;
      const addOn = unregistered ? addOns.get(user.serverId!)?.find((entry) => entry.port === port) : undefined;
      ports.push({
        port,
        status: user ? 'in-use' : own ? 'reserved' : blocked.has(port) ? 'blocked' : 'free',
        serverId,
        serverName: serverId === null ? null : (names.get(serverId) ?? null),
        purpose: unregistered ? (addOn?.purpose ?? 'other') : (own?.purpose ?? null),
        label: unregistered ? (addOn?.label ?? null) : (own?.label ?? null),
        protocols: [...new Set(active.map((listener) => listener.protocol))],
        unregistered,
      });
    }

    const unreachable: UnreachablePort[] = [];
    const suggested: number[] = [];
    for (const { serverId } of this.running()) {
      const outside = listeners.filter(
        (listener) =>
          listener.serverId === serverId &&
          !this.inRange(listener.port) &&
          !listener.loopback &&
          !(listener.protocol === 'udp' && listener.port >= FIRST_EPHEMERAL_PORT),
      );
      for (const port of [...new Set(outside.map((listener) => listener.port))].sort((a, b) => a - b)) {
        const addOn = addOns.get(serverId)?.find((entry) => entry.port === port);
        const suggestedPort = await this.lowestFree(suggested);
        const canMove = addOn?.file != null && suggestedPort !== null;
        if (canMove) suggested.push(suggestedPort);
        const label = addOn?.label ?? names.get(serverId) ?? serverId;
        const question = canMove ? ` Move it to ${suggestedPort}?` : ' Change it in the settings of the add-on that opened it.';
        unreachable.push({
          port,
          serverId,
          serverName: names.get(serverId) ?? serverId,
          label,
          protocols: [...new Set(outside.filter((listener) => listener.port === port).map((listener) => listener.protocol))],
          suggestedPort: canMove ? suggestedPort : null,
          canMove,
          message: `${label} listens on ${port}, which can't be reached from outside.${question}`,
        });
      }
    }
    return { min: this.range.min, max: this.range.max, ports, unreachable };
  }

  /** Changes the port in the settings of a known add-on and reserves the new one. */
  async moveAddOn(serverId: string, from: number, to: number): Promise<AddOnPort> {
    const dir = this.store.dir(serverId);
    const addOn = (await addOnPorts(dir)).find((entry) => entry.port === from && entry.file !== null);
    if (!addOn) throw badRequest(`Nothing this application can change uses port ${from}. Change it in the settings of the add-on.`);
    await this.assertAvailable(to, serverId);
    const { pattern } = KNOWN_ADD_ONS.find((entry) => entry.label === addOn.label)!;
    const file = path.join(dir, addOn.file!);
    const content = (await readTextIfExists(file)) ?? '';
    const usesCrlf = content.includes('\r\n');
    const changed = content.replace(/\r\n/g, '\n').replace(pattern, (_all, before: string) => `${before}${to}`);
    this.store.addPort(serverId, { port: to, purpose: addOn.purpose, label: addOn.label });
    try {
      await writeFileAtomic(file, usesCrlf ? changed.replace(/\n/g, '\r\n') : changed);
    } catch (error) {
      this.store.removePort(serverId, to);
      throw error;
    }
    return addOn;
  }
}
