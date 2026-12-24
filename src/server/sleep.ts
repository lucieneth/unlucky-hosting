import net from 'node:net';
import path from 'node:path';
import type { ServerProcessStatus } from '../supervisor/protocol.ts';
import type { Audit } from './audit.ts';
import { Doorman, type Knock, type KnockAnswer } from './doorman.ts';
import { ApiError, conflict, errorMessage } from './errors.ts';
import { openFile } from './files.ts';
import { readJsonIfExists } from './fs-utils.ts';
import type { Jobs } from './jobs.ts';
import { protocolOf } from './login-protocol.ts';
import { answersLogin, pingServer } from './ping.ts';
import { readProperties } from './properties.ts';
import type { Scheduler } from './scheduler.ts';
import { ICON_FILE, type Servers, type StartOptions } from './servers.ts';
import type { ServerRecord, ServerStore } from './store.ts';
import type { SupervisorClient } from './supervisor-client.ts';

const MINUTE_MS = 60_000;
/** Somebody who looks away for a moment should not lose the server to another one. */
const EMPTY_BEFORE_MAKING_ROOM_MS = 2 * MINUTE_MS;
const BEFORE_ACTION_MS = 10 * MINUTE_MS;
const WAIT_LIMIT_MS = 2 * MINUTE_MS;
const PORT_FREE_LIMIT_MS = 10_000;
const REOPEN_MS = 30_000;
/** Players are sent in after this time even when the server still does not answer. */
const ANSWER_LIMIT_MS = 15_000;
const ANSWER_RETRY_MS = 100;
const STATUS_CACHE_MS = 5000;
const USUAL_START_MS = 30_000;
const REMEMBERED_STARTS = 5;
/** The protocol allows 32767 characters for the whole answer. */
const MAX_STATUS_LENGTH = 32_767;
const MAX_ICON_BYTES = 20 * 1024;
const PLAYER_NAME = /^[A-Za-z0-9_.*-]{1,32}$/;
const IP_LIMIT = { count: 3, withinMs: 10 * MINUTE_MS };
const SERVER_LIMIT = { count: 6, withinMs: 30 * MINUTE_MS };

interface Options {
  store: ServerStore;
  servers: Servers;
  supervisor: SupervisorClient;
  jobs: Jobs;
  scheduler: Scheduler;
  audit: Audit;
  log: (message: string) => void;
  now?: () => number;
}

/**
 * Puts empty servers to sleep and wakes them up again.
 *
 * A sleeping server is turned off, so its memory is free. A doorman stands at its port instead.
 */
export class Sleep {
  private readonly options: Options;
  private readonly now: () => number;
  private open = false;
  private readonly doors = new Map<string, Doorman>();
  /** Doormen who gave the port to the starting server and only look after the players who wait. */
  private readonly aside = new Map<string, Doorman>();
  private readonly woken = new Set<string>();
  private readonly falling = new Set<string>();
  private readonly waking = new Map<string, Promise<string | null>>();
  /** Work at the port of one server is done one after another. */
  private readonly queues = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly statuses = new Map<string, { until: number; answer: Promise<Record<string, unknown>> }>();
  private readonly attempts = new Map<string, number[]>();
  private readonly states = new Map<string, ServerProcessStatus['state']>();

  constructor(options: Options) {
    this.options = options;
    this.now = options.now ?? Date.now;
    options.supervisor.on('state', (status) => this.follow(status));
    options.supervisor.on('connected', () => this.catchUp());
    options.servers.on('measured', (id) => void this.fallAsleepWhenEmpty(id));
    options.servers.on('changed', () => this.checkDoors());
  }

  start(): void {
    this.open = true;
    this.catchUp();
  }

  async close(): Promise<void> {
    this.open = false;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.all(this.queues.values());
    await Promise.all([...this.doors.values(), ...this.aside.values()].map((door) => door.close()));
    this.doors.clear();
    this.aside.clear();
  }

  /** Whose doorman listens on this port. */
  serverAt(port: number): string | null {
    for (const [id, door] of this.doors) if (door.port === port) return id;
    return null;
  }

  /** What was going on may have changed while nobody listened. */
  private catchUp(): void {
    if (!this.open) return;
    const { store, servers } = this.options;
    for (const record of store.list()) {
      if (!record.asleep) continue;
      const state = servers.process(record.id)?.state;
      if (servers.isUp(record.id) && state !== 'stopping') store.update(record.id, { asleep: false });
      this.settle(record.id);
    }
  }

  // The door

  private queue<T>(id: string, work: () => Promise<T>): Promise<T> {
    const result = (this.queues.get(id) ?? Promise.resolve()).then(work);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(id, settled);
    void settled.then(() => {
      if (this.queues.get(id) === settled) this.queues.delete(id);
    });
    return result;
  }

  private settle(id: string): void {
    this.queue(id, () => this.arrangeDoor(id)).catch((error: unknown) => this.options.log(`The port of the sleeping server ${id}: ${errorMessage(error)}`));
  }

  /** A sleeping server has a doorman at its port, any other has none. */
  private async arrangeDoor(id: string): Promise<void> {
    const { store, servers, log } = this.options;
    const record = store.find(id);
    const port = this.open && record?.asleep && !servers.isUp(id) ? store.gamePort(id) : null;
    const door = this.doors.get(id);
    if (door && door.port !== port) {
      this.doors.delete(id);
      await door.close();
    }
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    if (!record || port === null || this.doors.has(id)) return;

    const fresh = new Doorman({
      port,
      host: await this.address(id),
      status: (protocol) => this.status(id, protocol),
      knock: (knock) => this.knock(id, knock),
    });
    try {
      await fresh.open();
    } catch (error) {
      log(`Nobody can wake up ${id}, port ${port} could not be opened: ${errorMessage(error)}`);
      store.update(id, { wakeError: `Players can't wake it up, because port ${port} is in use by another program.` });
      servers.touch();
      this.timers.set(id, setTimeout(() => this.settle(id), REOPEN_MS).unref());
      return;
    }
    this.doors.set(id, fresh);
    if (record.wakeError?.startsWith("Players can't")) {
      store.update(id, { wakeError: null });
      servers.touch();
    }
  }

  private checkDoors(): void {
    const { store } = this.options;
    for (const [id, door] of this.doors) if (!store.find(id)?.asleep || store.gamePort(id) !== door.port) this.settle(id);
  }

  private async address(id: string): Promise<string | undefined> {
    return (await readProperties(this.options.store.dir(id)))['server-ip']?.trim() || undefined;
  }

  /** Right before a start. The port has to be really free, or the server would not start. */
  async leavePort(id: string): Promise<void> {
    await this.queue(id, async () => {
      const { store } = this.options;
      const door = this.doors.get(id);
      if (door) {
        this.doors.delete(id);
        await door.leavePort();
        await this.aside.get(id)?.close();
        this.aside.set(id, door);
        await untilFree(door.port, await this.address(id));
      }
      if (store.get(id).asleep) this.woken.add(id);
      store.update(id, { asleep: false, wakeError: null });
    }).catch((error: unknown) => {
      this.settle(id);
      throw error;
    });
  }

  /** The start did not even begin. */
  returnToPort(id: string, reason: string): void {
    if (this.woken.has(id)) this.couldNotWake(id, reason);
  }

  private follow(status: ServerProcessStatus): void {
    const { store, servers } = this.options;
    const { id, state } = status;
    const before = this.states.get(id);
    this.states.set(id, state);
    const record = store.find(id);
    if (!record) return;
    if (state === 'running' && before === 'starting' && status.startedAt !== null && status.readyAt !== null) {
      store.update(id, { startTimes: [...record.startTimes, status.readyAt - status.startedAt].slice(-REMEMBERED_STARTS) });
    }
    if (this.woken.has(id)) {
      if (state === 'running') {
        this.woken.delete(id);
        void this.letIn(id);
      } else if (state === 'stopping') {
        this.woken.delete(id);
        this.sendAway(id, `${record.name} was stopped.`);
      } else if (!servers.isUp(id)) {
        this.couldNotWake(id, status.note ?? 'The server stopped while it was starting.');
      }
    }
    if (record.asleep || this.doors.has(id)) this.settle(id);
  }

  /**
   * Sends in the players who wait, once the server takes them.
   *
   * With some mods a server closes new connections without a word for a moment after it says it is done. Players who
   * come in that moment would be thrown out.
   */
  private async letIn(id: string): Promise<void> {
    const door = this.aside.get(id);
    if (!door) return;
    const host = (await this.address(id).catch(() => undefined)) ?? '127.0.0.1';
    const until = Date.now() + ANSWER_LIMIT_MS;
    while (this.aside.get(id) === door && Date.now() < until) {
      if (this.states.get(id) !== 'running') return this.sendAway(id, 'The server was stopped.');
      const protocol = door.waitingProtocol;
      if (protocol === null || (await answersLogin(host, door.port, protocol))) break;
      await new Promise((resolve) => setTimeout(resolve, ANSWER_RETRY_MS));
    }
    // The server may have been started again in the meantime, with another doorman.
    if (this.aside.get(id) !== door) return;
    door.sendIn();
    this.aside.delete(id);
  }

  private couldNotWake(id: string, reason: string): void {
    const { store, servers } = this.options;
    this.woken.delete(id);
    const record = store.find(id);
    if (!record) return;
    this.sendAway(id, `${record.name} could not start. Ask its admin to have a look.`);
    store.update(id, { asleep: true, wakeError: `Could not wake up: ${reason}` });
    this.settle(id);
    servers.touch();
  }

  private sendAway(id: string, message: string): void {
    this.doors.get(id)?.refuse(message);
    this.aside.get(id)?.refuse(message);
    this.aside.delete(id);
  }

  // Falling asleep

  private async fallAsleepWhenEmpty(id: string): Promise<void> {
    const { store, servers, jobs, log } = this.options;
    const record = store.find(id);
    const empty = servers.emptyForMs(id);
    if (!this.open || !record || record.sleepAfter === 0 || empty === null || empty < record.sleepAfter * MINUTE_MS) return;
    if (this.falling.has(id) || jobs.active(id) || this.hasActionSoon(id)) return;
    try {
      await this.putToSleep(id);
    } catch (error) {
      // Somebody has just joined, for example. The next count decides again.
      if (!(error instanceof ApiError)) log(`Could not put ${id} to sleep: ${errorMessage(error)}`);
    }
  }

  private hasActionSoon(id: string): boolean {
    const next = this.options.scheduler.nextAction(id);
    return next !== null && next - this.now() <= BEFORE_ACTION_MS;
  }

  /** Saves the world and turns the server off. Joining it turns it on again. */
  async putToSleep(id: string): Promise<void> {
    const { store, servers, supervisor, jobs } = this.options;
    const record = store.get(id);
    jobs.assertIdle(id, record.name);
    if (record.sleepAfter === 0) throw conflict('Turn on Sleep when empty in Settings → Performance first.', 'sleep-off');
    if (servers.process(id)?.state !== 'running') throw conflict(`${record.name} is not running.`, 'not-running');
    if (this.falling.has(id)) return;
    this.falling.add(id);
    try {
      const port = store.gamePort(id);
      const answer = port === null ? null : await pingServer('127.0.0.1', port).catch(() => null);
      if (answer === null) throw conflict(`${record.name} does not say how many players are online, so it stays awake.`, 'players-unknown');
      if (answer.online > 0) throw conflict(`Somebody is playing on ${record.name}.`, 'players-online');
      jobs.assertIdle(id, record.name);
      store.update(id, { asleep: true, wakeError: null, sleepStatus: rememberedStatus(answer.status, answer.max) });
      this.statuses.delete(id);
      try {
        await supervisor.call('stop', { id });
      } catch (error) {
        store.update(id, { asleep: false });
        throw error;
      }
      servers.touch();
    } finally {
      this.falling.delete(id);
    }
  }

  // Waking up

  /** Starts a server. When memory is short, empty servers are put to sleep first. Returns the id of a job when it takes longer. */
  wake(id: string, options: StartOptions = {}): Promise<string | null> {
    const running = this.waking.get(id);
    if (running) return running;
    const started = this.startOrMakeRoom(id, options).finally(() => this.waking.delete(id));
    this.waking.set(id, started);
    return started;
  }

  private async startOrMakeRoom(id: string, options: StartOptions): Promise<string | null> {
    const { servers, jobs, store } = this.options;
    let jobId: string | null;
    try {
      jobId = await servers.start(id, options);
    } catch (error) {
      const others = error instanceof ApiError && error.code === 'memory' ? this.whoCanMakeRoom(id) : null;
      if (others === null) throw error;
      const title = `Putting ${others.map((other) => other.name).join(' and ')} to sleep to free memory`;
      jobId = jobs.start({ serverId: id, serverName: store.get(id).name, kind: 'start', title }, async (handle) => {
        for (const other of others) {
          await this.putToSleep(other.id);
          await servers.stopAndWait(other.id);
        }
        await servers.launch(id, {}, handle);
      }).id;
    }
    if (jobId !== null && store.get(id).asleep) {
      jobs.finished(jobId).catch((error: unknown) => {
        if (store.find(id)?.asleep && !servers.isUp(id)) this.couldNotWake(id, errorMessage(error));
      });
    }
    return jobId;
  }

  /** Empty servers that free enough memory together. Those that are empty the longest go first. */
  private whoCanMakeRoom(id: string): ServerRecord[] | null {
    const { store, servers, jobs } = this.options;
    const { neededMb, availableMb } = servers.memory(store.get(id));
    let missing = neededMb - availableMb;
    const empty = store
      .list()
      .map((record) => ({ record, emptyMs: servers.emptyForMs(record.id) ?? 0 }))
      .filter(({ record, emptyMs }) => record.id !== id && record.sleepAfter > 0 && emptyMs >= EMPTY_BEFORE_MAKING_ROOM_MS)
      .filter(({ record }) => servers.process(record.id)?.state === 'running' && !jobs.active(record.id) && !this.hasActionSoon(record.id))
      .sort((a, b) => b.emptyMs - a.emptyMs);
    const chosen: ServerRecord[] = [];
    for (const { record } of empty) {
      if (missing <= 0) break;
      chosen.push(record);
      missing -= servers.memoryInUseMb(record);
    }
    return missing <= 0 && chosen.length > 0 ? chosen : null;
  }

  /** Somebody wants to join a sleeping server. */
  private async knock(id: string, knock: Knock): Promise<KnockAnswer> {
    const { store, jobs, servers, audit, log } = this.options;
    const record = store.get(id);
    const refusal = await this.refusal(record, knock);
    if (refusal) return { wait: false, message: refusal };

    const job = jobs.active(id);
    if (job && job.kind !== 'start') return { wait: false, message: `${record.name} is busy right now. Try again in a few minutes.` };
    if (!job && !this.waking.has(id)) {
      const now = this.now();
      const waitMs = this.countAttempt(`ip ${knock.ip}`, IP_LIMIT, now) || this.countAttempt(`server ${id}`, SERVER_LIMIT, now);
      if (waitMs > 0) return { wait: false, message: `Too many attempts to wake it up. Try again in ${inWords(waitMs)}.` };
      try {
        await this.wake(id);
        audit.record(`${knock.name} (player)`, { id, name: record.name }, 'server.wake', 'Woke it up by joining');
      } catch (error) {
        log(`${knock.name} could not wake up ${id}: ${errorMessage(error)}`);
        const isMemory = error instanceof ApiError && error.code === 'memory';
        store.update(id, { wakeError: `Could not wake up: ${errorMessage(error)}` });
        servers.touch();
        return { wait: false, message: isMemory ? 'Not enough memory right now.' : `${record.name} could not start. Ask its admin to have a look.` };
      }
    }
    const expectedMs = usualStart(record.startTimes);
    const message = `Waking up ${record.name}. Join again in about ${inWords(expectedMs)}.`;
    if (expectedMs > WAIT_LIMIT_MS) return { wait: false, message };
    setTimeout(() => (this.aside.get(id) ?? this.doors.get(id))?.refuse(`${record.name} is still starting. Join again in a minute.`), WAIT_LIMIT_MS).unref();
    return { wait: true, message };
  }

  /** The name is not verified yet, so this only keeps strangers and mistakes out. The server itself checks who gets in. */
  private async refusal(record: ServerRecord, { name, ip }: Knock): Promise<string | null> {
    if (record.sleepWake === 'nobody') return `${record.name} is sleeping. It can only be woken up in Unlucky Hosting.`;
    const dir = this.options.store.dir(record.id);
    const list = async (file: string) => {
      const entries = await readJsonIfExists<{ name?: unknown; ip?: unknown; expires?: unknown }[]>(path.join(dir, file)).catch(() => null);
      return Array.isArray(entries) ? entries : [];
    };
    const [bannedNames, bannedIps] = await Promise.all([list('banned-players.json'), list('banned-ips.json')]);
    const has = (entries: { name?: unknown }[]) => entries.some((entry) => String(entry?.name).toLowerCase() === name.toLowerCase());
    if (!PLAYER_NAME.test(name) || has(bannedNames.filter(isInForce)) || bannedIps.filter(isInForce).some((entry) => entry?.ip === ip)) {
      return `You can't wake up ${record.name}.`;
    }
    if (record.sleepWake === 'anyone') return null;
    const hasWhitelist = (await readProperties(dir))['white-list'] === 'true';
    const known = await Promise.all([list('whitelist.json'), list('ops.json'), hasWhitelist ? [] : list('usercache.json')]);
    return known.some(has) ? null : `${record.name} is sleeping. Only players it already knows can wake it up.`;
  }

  /** Returns how long to wait when there were too many attempts, otherwise 0. */
  private countAttempt(key: string, limit: { count: number; withinMs: number }, now: number): number {
    const recent = (this.attempts.get(key) ?? []).filter((at) => now - at < limit.withinMs);
    const waitMs = recent.length >= limit.count ? recent[0]! + limit.withinMs - now : 0;
    if (waitMs === 0) recent.push(now);
    this.attempts.set(key, recent);
    if (this.attempts.size > 1000) this.attempts.delete(this.attempts.keys().next().value!);
    return waitMs;
  }

  // The server list

  private async status(id: string, protocol: number): Promise<string> {
    let cached = this.statuses.get(id);
    if (!cached || cached.until < Date.now()) {
      cached = { until: Date.now() + STATUS_CACHE_MS, answer: this.buildStatus(id) };
      this.statuses.set(id, cached);
    }
    const answer = await cached.answer;
    const record = this.options.store.get(id);
    const version = answer.version ?? { name: record.mcVersion ?? 'Sleeping', protocol: (record.mcVersion && protocolOf(record.mcVersion)) || protocol };
    const text = JSON.stringify({ ...answer, version });
    return text.length <= MAX_STATUS_LENGTH ? text : JSON.stringify({ description: answer.description, players: answer.players, version });
  }

  private async buildStatus(id: string): Promise<Record<string, unknown>> {
    const { store } = this.options;
    const record = store.get(id);
    const properties = { ...(await readProperties(store.dir(id))), ...record.pendingProperties };
    const { maxPlayers, ...saved } = record.sleepStatus ?? {};
    const [firstLine] = (properties.motd ?? 'A Minecraft Server').split('\n');
    const hint = record.sleepWake === 'nobody' ? 'Sleeping.' : 'Sleeping. Join to wake it up.';
    const favicon = await this.favicon(id);
    return {
      ...saved,
      description: { text: `${firstLine}\n§r§7${hint}` },
      players: { online: 0, max: typeof maxPlayers === 'number' ? maxPlayers : Number(properties['max-players']) || 20 },
      ...(favicon ? { favicon } : {}),
    };
  }

  private async favicon(id: string): Promise<string | null> {
    // Opened like any other file of the server, so a link can't show a file from somewhere else to everybody.
    const icon = await openFile(this.options.store.dir(id), ICON_FILE).catch(() => null);
    if (!icon) return null;
    try {
      return icon.size > MAX_ICON_BYTES ? null : `data:image/png;base64,${(await icon.read()).toString('base64')}`;
    } finally {
      await icon.close();
    }
  }
}

/** What a client needs to know to be allowed to join, for example the list of mods. */
function rememberedStatus(status: Record<string, unknown>, maxPlayers: number): Record<string, unknown> {
  const { players: _players, description: _description, favicon: _favicon, ...rest } = status;
  const whole = { ...rest, maxPlayers };
  return JSON.stringify(whole).length <= MAX_STATUS_LENGTH ? whole : { version: status.version, maxPlayers };
}

function isInForce(entry: { expires?: unknown } | null): boolean {
  const until = Date.parse(String(entry?.expires));
  return Number.isNaN(until) || until > Date.now();
}

function usualStart(times: number[]): number {
  if (times.length === 0) return USUAL_START_MS;
  return [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)]!;
}

function inWords(ms: number): string {
  const seconds = Math.max(5, Math.ceil(ms / 5000) * 5);
  return seconds <= 90 ? `${seconds} seconds` : `${Math.ceil(seconds / 60)} minutes`;
}

async function untilFree(port: number, host: string | undefined): Promise<void> {
  const until = Date.now() + PORT_FREE_LIMIT_MS;
  while (!(await canListen(port, host))) {
    if (Date.now() > until) throw conflict(`Port ${port} did not become free.`, 'port-in-use');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function canListen(port: number, host: string | undefined): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen({ port, host }, () => server.close(() => resolve(true)));
  });
}
