import { EventEmitter } from 'node:events';
import { statSync } from 'node:fs';
import path from 'node:path';
import type { Role, Server } from '../shared/api.ts';
import { logMessage } from '../supervisor/log-events.ts';
import { readHostMemory, requiredMemoryMb, type HostMemory } from '../supervisor/memory.ts';
import type { ConsoleLine, LaunchSpec, ProcessState, ServerProcessStatus } from '../supervisor/protocol.ts';
import type { Accounts, SessionUser } from './accounts.ts';
import { eulaAccepted } from './detect.ts';
import { badRequest, conflict, errorMessage } from './errors.ts';
import { exists, readTextIfExists, writeFileAtomic } from './fs-utils.ts';
import type { JavaManager } from './java.ts';
import type { JobHandle, Jobs } from './jobs.ts';
import { javaArguments, setUserJvmMemory, USER_JVM_ARGS } from './launch.ts';
import { protocolOf } from './login-protocol.ts';
import { pingServer } from './ping.ts';
import type { Ports } from './ports.ts';
import { readProperties, writeProperties } from './properties.ts';
import { ProcessHistory } from './resources.ts';
import type { ServerRecord, ServerStore } from './store.ts';
import type { SupervisorClient } from './supervisor-client.ts';

const PING_MS = 10_000;
const PING_PAUSED_MS = 30_000;
const PING_FAILURES_SHOWN = 2;
/** A big world with many mods can take a while to save. */
const STOP_LIMIT_MS = 15 * 60_000;
const JOIN_LEAVE = /^([A-Za-z0-9_.*-]{1,32}) (joined|left) the game$/;
export const ICON_FILE = 'server-icon.png';

export const EULA_TEXT = '# Accepted in Unlucky Hosting. The agreement: https://aka.ms/MinecraftEULA\neula=true\n';

interface Live {
  history: ProcessHistory;
  online: number;
  max: number;
  sample: string[];
  answered: boolean;
  failures: number;
  /** Since when nobody is online. Null when somebody is, or when it is not known. */
  emptySince: number | null;
  /** Everybody seen joining and not leaving since the start. */
  names: Set<string>;
  memoryUsedMb: number | null;
  timer: NodeJS.Timeout | null;
}

export interface StartOptions {
  force?: boolean;
}

/** Holds the ports of sleeping servers, see sleep.ts. */
interface PortKeeper {
  leavePort(id: string): Promise<void>;
  returnToPort(id: string, reason: string): void;
}

export const formatGb = (mb: number) => `${(Math.round((mb / 1024) * 10) / 10).toFixed(1).replace(/\.0$/, '')} GB`;

const isUp = (state: ProcessState | undefined) => state === 'starting' || state === 'running' || state === 'stopping';

interface Options {
  store: ServerStore;
  supervisor: SupervisorClient;
  jobs: Jobs;
  java: JavaManager;
  accounts: Accounts;
  log: (message: string) => void;
  hostMemory?: () => HostMemory;
  now?: () => number;
  pingMs?: number;
}

/** Runs servers through the supervisor and keeps track of what they are doing. */
export class Servers extends EventEmitter<{ changed: []; measured: [id: string] }> {
  readonly hostMemory: () => HostMemory;
  private readonly store: ServerStore;
  private readonly supervisor: SupervisorClient;
  private readonly jobs: Jobs;
  private readonly java: JavaManager;
  private readonly accounts: Accounts;
  private readonly log: (message: string) => void;
  private readonly live = new Map<string, Live>();
  private readonly now: () => number;
  private readonly pingMs: number;
  private ports: Ports | null = null;
  private keeper: PortKeeper | null = null;
  private closed = false;

  constructor(options: Options) {
    super();
    this.store = options.store;
    this.supervisor = options.supervisor;
    this.jobs = options.jobs;
    this.java = options.java;
    this.accounts = options.accounts;
    this.log = options.log;
    this.hostMemory = options.hostMemory ?? readHostMemory;
    this.now = options.now ?? Date.now;
    this.pingMs = options.pingMs ?? PING_MS;
    this.supervisor.on('state', (status) => this.follow(status));
    this.supervisor.on('console', (id, lines) => this.readNames(id, lines));
    this.supervisor.on('connected', () => void this.catchUp());
    this.jobs.on('job', () => this.emit('changed'));
  }

  usePorts(ports: Ports): void {
    this.ports = ports;
  }

  useKeeper(keeper: PortKeeper): void {
    this.keeper = keeper;
  }

  close(): void {
    this.closed = true;
    for (const live of this.live.values()) if (live.timer) clearTimeout(live.timer);
    this.live.clear();
  }

  // What is going on

  process(id: string): ServerProcessStatus | undefined {
    return this.supervisor.status(id);
  }

  isUp(id: string): boolean {
    return isUp(this.process(id)?.state);
  }

  running(): { serverId: string; pid: number }[] {
    return [...this.supervisor.statuses.values()]
      .filter((status) => status.pid !== null && isUp(status.state) && this.store.find(status.id) !== null)
      .map((status) => ({ serverId: status.id, pid: status.pid! }));
  }

  /** Null when nobody answered, so it is not known. */
  onlineCount(id: string): number | null {
    const live = this.live.get(id);
    return live?.answered ? live.online : null;
  }

  resourceSamples(id: string) {
    return this.live.get(id)?.history.samples.slice() ?? [];
  }

  /** How long nobody has been online. Null when somebody is, or when it is not known. */
  emptyForMs(id: string): number | null {
    const since = this.live.get(id)?.emptySince ?? null;
    return since === null ? null : this.now() - since;
  }

  onlineNames(id: string): string[] {
    const live = this.live.get(id);
    if (!live) return [];
    const names = live.answered && live.names.size !== live.online ? new Set([...live.names, ...live.sample]) : live.names;
    return [...names].sort((a, b) => a.localeCompare(b));
  }

  view(record: ServerRecord, role: Role): Server {
    const status = this.process(record.id);
    const job = this.jobs.active(record.id);
    const processState = status?.state ?? 'stopped';
    const live = this.live.get(record.id);
    const paused = processState === 'running' && status!.paused;
    const asleep = record.asleep && !isUp(processState);
    return {
      id: record.id,
      name: record.name,
      software: record.software,
      mcVersion: record.mcVersion,
      loaderVersion: record.loaderVersion,
      role,
      state: job ? 'working' : asleep ? 'sleeping' : paused ? 'paused' : processState,
      processState,
      note: asleep ? record.wakeError : (status?.note ?? null),
      sleepAfter: record.sleepAfter,
      startedAt: isUp(processState) ? (status?.startedAt ?? null) : null,
      stoppingSince: status?.stoppingSince ?? null,
      players: live?.answered ? { online: live.online, max: live.max } : null,
      memoryMb: record.memoryMb,
      memoryUsedMb: live?.memoryUsedMb ?? null,
      port: this.store.gamePort(record.id),
      playerAddress: record.playerAddress,
      iconVersion: this.iconVersion(record.id),
      needsRestart: record.needsRestart && isUp(processState),
      modUpdates: role === 'operator' ? 0 : this.store.modUpdates(record.id),
      backupError: record.backupError,
      job,
    };
  }

  list(user: SessionUser): Server[] {
    const servers: Server[] = [];
    for (const record of this.store.list()) {
      const role = this.accounts.roleFor(user, record.id);
      if (role) servers.push(this.view(record, role));
    }
    return servers;
  }

  /** Call after changing anything that people see. */
  touch(): void {
    this.emit('changed');
  }

  private iconVersion(id: string): string | null {
    const info = statSync(path.join(this.store.dir(id), ICON_FILE), { throwIfNoEntry: false });
    return info?.isFile() ? `${Math.round(info.mtimeMs)}-${info.size}` : null;
  }

  private follow(status: ServerProcessStatus): void {
    if (this.closed) return;
    const live = this.live.get(status.id);
    if (!isUp(status.state)) {
      if (live?.timer) clearTimeout(live.timer);
      this.live.delete(status.id);
    } else if (!live) {
      const fresh: Live = { history: new ProcessHistory(), online: 0, max: 0, sample: [], answered: false, failures: 0, emptySince: null, names: new Set(), memoryUsedMb: null, timer: null };
      this.live.set(status.id, fresh);
      this.schedule(status.id, fresh, 0);
    } else if (status.state === 'running' && !live.answered) {
      this.schedule(status.id, live, 0);
    }
    this.emit('changed');
  }

  private schedule(id: string, live: Live, delayMs: number): void {
    if (live.timer) clearTimeout(live.timer);
    live.timer = setTimeout(() => void this.measure(id, live), delayMs);
  }

  private async measure(id: string, live: Live): Promise<void> {
    const status = this.process(id);
    if (!status || !isUp(status.state)) return;
    const before = JSON.stringify([live.online, live.max, live.answered, live.sample, live.memoryUsedMb]);
    live.memoryUsedMb = await live.history.sample(status.pid);
    // The server may have stopped, or the application may have closed its database, in the meantime.
    if (this.live.get(id) !== live) return;
    const port = this.store.gamePort(id);
    if (status.state === 'running' && port !== null) {
      try {
        const { online, max, names } = await pingServer('127.0.0.1', port);
        const emptySince = online > 0 ? null : (live.emptySince ?? this.now());
        Object.assign(live, { online, max, emptySince, sample: names.filter((name) => JOIN_LEAVE.test(`${name} joined the game`)), answered: true, failures: 0 });
      } catch {
        live.failures += 1;
        live.emptySince = null;
        if (live.failures > PING_FAILURES_SHOWN) live.answered = false;
      }
    }
    if (this.live.get(id) !== live) return;
    this.schedule(id, live, this.process(id)?.paused ? Math.max(PING_PAUSED_MS, this.pingMs) : this.pingMs);
    if (JSON.stringify([live.online, live.max, live.answered, live.sample, live.memoryUsedMb]) !== before) this.emit('changed');
    this.emit('measured', id);
  }

  private readNames(id: string, lines: ConsoleLine[]): void {
    const live = this.live.get(id);
    if (!live) return;
    let changed = false;
    for (const line of lines) {
      const match = line.stream === 'out' ? JOIN_LEAVE.exec(logMessage(line.text) ?? '') : null;
      if (!match) continue;
      if (match[2] === 'joined') live.names.add(match[1]!);
      else live.names.delete(match[1]!);
      changed = true;
    }
    if (changed) this.schedule(id, live, 500);
  }

  /** After a restart of the web the players who are already online are found in the saved console lines. */
  private async catchUp(): Promise<void> {
    for (const status of this.supervisor.statuses.values()) {
      this.follow(status);
      if (!isUp(status.state)) continue;
      try {
        const lines = await this.supervisor.consoleLines(status.id);
        this.readNames(status.id, lines.filter((line) => line.at >= (status.startedAt ?? 0)));
      } catch (error) {
        this.log(`Could not read the console of ${status.id}: ${errorMessage(error)}`);
      }
    }
    this.emit('changed');
  }

  async waitFor(id: string, check: (state: ProcessState) => boolean, limitMs: number): Promise<ProcessState | null> {
    const state = () => this.process(id)?.state ?? 'stopped';
    if (check(state())) return state();
    return new Promise((resolve) => {
      const finish = (result: ProcessState | null) => {
        clearTimeout(timer);
        this.supervisor.off('state', onState);
        resolve(result);
      };
      const onState = () => check(state()) && finish(state());
      const timer = setTimeout(() => finish(null), limitMs);
      this.supervisor.on('state', onState);
    });
  }

  // Starting and stopping

  private async checkStart(record: ServerRecord, force: boolean, freedMb: number): Promise<void> {
    const dir = this.store.dir(record.id);
    if (!(await exists(dir))) throw conflict(`The folder ${record.id} is missing in the servers folder.`, 'folder-missing');
    const main = record.launch.kind === 'jar' ? record.launch.jar : record.launch.argsFile;
    if (!(await exists(path.join(dir, main)))) throw conflict(`The file ${main} that starts the server is missing.`, 'file-missing');
    if (!(await eulaAccepted(dir))) throw conflict('An admin has to accept the Minecraft EULA for this server first.', 'eula');

    const port = this.store.gamePort(record.id);
    const occupied = port === null ? null : await this.ports!.occupiedBy(record.id, port);
    if (occupied) {
      const owner = occupied.serverId === null ? 'another program' : this.store.get(occupied.serverId).name;
      throw conflict(`Port ${port} is in use by ${owner}.`, 'port-in-use');
    }

    const { neededMb: needed, availableMb: available } = this.memory(record, freedMb);
    if (needed > available && !force) {
      const others = this.running().filter(({ serverId }) => serverId !== record.id).map(({ serverId }) => this.store.get(serverId));
      const empty = others.filter((other) => this.onlineCount(other.id) === 0);
      const [biggest] = (empty.length > 0 ? empty : others).sort((a, b) => this.memoryInUseMb(b) - this.memoryInUseMb(a));
      const advice = !biggest
        ? 'Free some memory on this machine or give the server less.'
        : biggest.sleepAfter > 0 && empty.length > 0
          ? `Put ${biggest.name} to sleep or stop it first.`
          : `Stop ${biggest.name} first.`;
      throw conflict(`${record.name} needs ${formatGb(needed)} of memory but only ${formatGb(available)} is free. ${advice}`, 'memory');
    }
  }

  memory(record: ServerRecord, freedMb = 0): { neededMb: number; availableMb: number } {
    return { neededMb: requiredMemoryMb(record.memoryMb), availableMb: this.hostMemory().availableMb + freedMb };
  }

  memoryInUseMb(record: ServerRecord): number {
    return this.live.get(record.id)?.memoryUsedMb ?? record.memoryMb;
  }

  /** Settings that live in files are written right before a start, because the server may have overwritten them. */
  private async prepare(record: ServerRecord): Promise<LaunchSpec> {
    const dir = this.store.dir(record.id);
    const port = this.store.gamePort(record.id);
    await writeProperties(dir, {
      ...record.pendingProperties,
      ...(port === null ? {} : { 'server-port': String(port) }),
      ...((record.sleepAfter > 0 || record.asleep) && (await this.knowsTransfers(record)) ? { 'accepts-transfers': 'true' } : {}),
    });
    if (record.launch.kind === 'args') {
      const file = path.join(dir, USER_JVM_ARGS);
      const content = (await readTextIfExists(file)) ?? '';
      const changed = setUserJvmMemory(content, record.memoryMb);
      if (changed !== content) await writeFileAtomic(file, changed);
    }
    const { command, prefix } = this.java.command(record.java);
    return { command, args: [...prefix, ...javaArguments(record.launch, record.memoryMb, record.jvmArgs)], cwd: dir, memoryMb: record.memoryMb };
  }

  /** Players who waited for a sleeping server come back through a transfer, which exists since Minecraft 1.20.5. */
  private async knowsTransfers(record: ServerRecord): Promise<boolean> {
    if (record.mcVersion !== null && protocolOf(record.mcVersion) !== null) return true;
    return 'accepts-transfers' in (await readProperties(this.store.dir(record.id)));
  }

  private started(id: string): void {
    this.store.update(id, { pendingProperties: {}, needsRestart: false, lastStartedAt: Date.now() });
    this.emit('changed');
  }

  /** Starts without looking at running jobs. For jobs that turn the server off and on by themselves. */
  async launch(id: string, options: StartOptions = {}, job?: JobHandle): Promise<void> {
    const record = this.store.get(id);
    await this.checkStart(record, options.force ?? false, 0);
    await this.java.ensure(record.java, (message, fraction) => job?.update(message, fraction));
    const spec = await this.prepare(record);
    await this.keeper?.leavePort(id);
    try {
      await this.supervisor.call('start', { id, spec });
    } catch (error) {
      this.keeper?.returnToPort(id, errorMessage(error));
      throw error;
    }
    this.started(id);
  }

  /** Returns the id of a job when Java has to be downloaded first. */
  async start(id: string, options: StartOptions = {}): Promise<string | null> {
    const record = this.store.get(id);
    this.jobs.assertIdle(id, record.name);
    if (this.isUp(id)) throw conflict(`${record.name} is already running.`, 'running');
    if (this.java.has(record.java)) {
      await this.launch(id, options);
      return null;
    }
    await this.checkStart(record, options.force ?? false, 0);
    const job = this.jobs.start({ serverId: id, serverName: record.name, kind: 'start', title: 'Getting ready to start' }, (handle) =>
      this.launch(id, options, handle),
    );
    return job.id;
  }

  async restart(id: string, options: StartOptions = {}): Promise<string | null> {
    const record = this.store.get(id);
    this.jobs.assertIdle(id, record.name);
    if (!this.isUp(id)) return this.start(id, options);
    if (this.process(id)!.state === 'stopping') throw conflict(`${record.name} is stopping. Start it when it is off.`, 'stopping');
    await this.checkStart(record, options.force ?? false, this.live.get(id)?.memoryUsedMb ?? record.memoryMb);
    const again = async () => {
      await this.supervisor.call('stop', { id, thenStart: await this.prepare(this.store.get(id)) });
      this.started(id);
    };
    if (this.java.has(record.java)) {
      await again();
      return null;
    }
    const job = this.jobs.start({ serverId: id, serverName: record.name, kind: 'start', title: 'Getting ready to restart' }, async (handle) => {
      await this.java.ensure(record.java, (message, fraction) => handle.update(message, fraction));
      await again();
    });
    return job.id;
  }

  async stop(id: string): Promise<void> {
    const record = this.store.get(id);
    this.jobs.assertIdle(id, record.name);
    if (record.asleep) this.store.update(id, { asleep: false, wakeError: null });
    if (record.asleep && !this.isUp(id)) this.emit('changed');
    else await this.supervisor.call('stop', { id });
  }

  /** For jobs. A server that hangs can still be ended with Force stop while the job waits. */
  async stopAndWait(id: string): Promise<void> {
    if (this.isUp(id)) await this.supervisor.call('stop', { id });
    const state = await this.waitFor(id, (current) => !isUp(current), STOP_LIMIT_MS);
    if (state === null) throw conflict('The server did not stop. Use Force stop and try again.', 'not-stopped');
  }

  async kill(id: string): Promise<void> {
    if (this.process(id)?.state !== 'stopping') throw conflict('Press Stop first, so the server can save the world.', 'not-stopping');
    await this.supervisor.call('kill', { id });
  }

  // Console

  /** Accepts exactly one line. Anything else could smuggle in a second command. */
  async command(id: string, text: string): Promise<string> {
    if (/[\p{Cc}\u2028\u2029]/u.test(text)) throw badRequest('Send one line at a time.');
    const line = text.trim().replace(/^\//, '').trim();
    if (line === '') throw badRequest('Write a command first.');
    const state = this.process(id)?.state;
    if (state !== 'running' && state !== 'starting') throw conflict('The server is not running.', 'not-running');
    await this.supervisor.call('write', { id, line });
    return line;
  }

  /** Sends a command and waits until the server writes the answer to its console. */
  async commandAndWait(id: string, text: string, answer: RegExp, limitMs: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        this.supervisor.off('console', onConsole);
        this.supervisor.off('state', onState);
        if (error) reject(error);
        else resolve();
      };
      const onConsole = (from: string, lines: ConsoleLine[]) => {
        if (from === id && lines.some((line) => line.stream === 'out' && answer.test(logMessage(line.text) ?? ''))) finish();
      };
      const onState = (status: ServerProcessStatus) => {
        if (status.id === id && !isUp(status.state)) finish(conflict('The server stopped before it finished.', 'not-running'));
      };
      const timer = setTimeout(() => finish(conflict(`The server did not finish "${text}" in time.`, 'no-answer')), limitMs);
      this.supervisor.on('console', onConsole);
      this.supervisor.on('state', onState);
      this.command(id, text).catch(finish);
    });
  }

  async acceptEula(id: string): Promise<void> {
    const file = path.join(this.store.dir(id), 'eula.txt');
    if (!(await eulaAccepted(this.store.dir(id)))) await writeFileAtomic(file, EULA_TEXT);
  }
}
