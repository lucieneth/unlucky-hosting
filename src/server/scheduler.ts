import type { z } from 'zod';
import type { Schedule, ScheduleBody } from '../shared/api.ts';
import type { Audit } from './audit.ts';
import type { Backups } from './backups.ts';
import type { Db } from './db.ts';
import { badRequest, conflict, errorMessage, notFound } from './errors.ts';
import type { Jobs } from './jobs.ts';
import { modFolder, type Mods } from './mods.ts';
import { nextRun } from './schedule-time.ts';
import type { Servers } from './servers.ts';
import type { ServerStore } from './store.ts';

const MINUTE_MS = 60_000;
/** Also how long a change of the system clock can go unnoticed. */
const LONGEST_SLEEP_MS = MINUTE_MS;
const MISSED_AFTER_MS = 5 * MINUTE_MS;
const WARNING_GRACE_MS = 30_000;
const BUSY_LIMIT_MS = 30 * MINUTE_MS;
const START_LIMIT_MS = 10 * MINUTE_MS;
const STOP_LIMIT_MS = 15 * MINUTE_MS;
const MISSED = 'Skipped: the application was not running.';
const WAS_OFF = 'Skipped: the server was off.';
const WAS_ASLEEP = 'Skipped: the server was sleeping.';
const WHO = 'Schedule';

type Body = z.output<typeof ScheduleBody>;

interface Row {
  id: number;
  server_id: string;
  action: Schedule['action'];
  command: string;
  repeat: string;
  warn_minutes: string;
  enabled: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_result: string | null;
  last_ok: number | null;
  created_at: number;
}

interface Options {
  db: Db;
  store: ServerStore;
  servers: Servers;
  backups: Backups;
  mods: Mods;
  jobs: Jobs;
  audit: Audit;
  timeZone: string;
  log: (message: string) => void;
  now?: () => number;
}

export class Scheduler {
  private readonly options: Options;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  /** Warnings already sent for the next run of a schedule. */
  private readonly warned = new Map<number, { run: number; minutes: Set<number> }>();

  constructor(options: Options) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  start(): void {
    this.started = true;
    this.tick();
  }

  close(): void {
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
  }

  // Changing schedules

  list(serverId: string): Schedule[] {
    return (this.options.db.prepare('SELECT * FROM schedules WHERE server_id = ? ORDER BY next_run_at IS NULL, next_run_at, id').all(serverId) as Row[]).map(toSchedule);
  }

  get(serverId: string, id: number): Schedule {
    const row = this.options.db.prepare('SELECT * FROM schedules WHERE server_id = ? AND id = ?').get(serverId, id) as Row | undefined;
    if (!row) throw notFound('That schedule no longer exists.');
    return toSchedule(row);
  }

  create(serverId: string, body: Body): Schedule {
    const { db, timeZone } = this.options;
    const now = this.now();
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO schedules (server_id, action, command, repeat, warn_minutes, enabled, next_run_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(serverId, ...columns(body), body.enabled ? nextRun(body.repeat, now, now, timeZone) : null, now);
    this.plan();
    return this.get(serverId, Number(lastInsertRowid));
  }

  update(serverId: string, id: number, body: Body): Schedule {
    const { db, timeZone } = this.options;
    const before = this.get(serverId, id);
    const now = this.now();
    // Changing for example a warning does not move the next run of "every 6 hours".
    const isSameTime = before.enabled && JSON.stringify(before.repeat) === JSON.stringify(body.repeat);
    const next = !body.enabled ? null : isSameTime ? before.nextRunAt : nextRun(body.repeat, now, now, timeZone);
    db.prepare('UPDATE schedules SET action = ?, command = ?, repeat = ?, warn_minutes = ?, enabled = ?, next_run_at = ? WHERE id = ?').run(...columns(body), next, id);
    this.plan();
    return this.get(serverId, id);
  }

  remove(serverId: string, id: number): void {
    this.get(serverId, id);
    this.options.db.prepare('DELETE FROM schedules WHERE id = ?').run(id);
    this.warned.delete(id);
    this.plan();
  }

  /** Every server is backed up daily from the beginning, and its mods are checked for updates. */
  addDefaults(serverId: string): void {
    const daily = (action: Body['action'], time: string) => this.create(serverId, { action, command: '', repeat: { kind: 'daily', time }, warnMinutes: [], enabled: true });
    daily('backup', '04:00');
    if (modFolder(this.options.store.get(serverId).software)) daily('check-updates', '05:00');
  }

  /** When something is going to happen with the server. Looking for updates does not touch it. */
  nextAction(serverId: string): number | null {
    return this.enabled().find((row) => row.server_id === serverId && row.action !== 'check-updates')?.next_run_at ?? null;
  }

  // Running them

  private enabled(): Row[] {
    return this.options.db.prepare('SELECT * FROM schedules WHERE enabled = 1 AND next_run_at IS NOT NULL ORDER BY next_run_at, id').all() as Row[];
  }

  /** Sleeps until the nearest warning or run. */
  private plan(): void {
    if (!this.started) return;
    if (this.timer) clearTimeout(this.timer);
    const now = this.now();
    let nearest = now + LONGEST_SLEEP_MS;
    for (const row of this.enabled()) {
      const moments = [row.next_run_at!, ...warnings(row).map((minutes) => row.next_run_at! - minutes * MINUTE_MS)];
      for (const moment of moments) if (moment > now && moment < nearest) nearest = moment;
    }
    this.timer = setTimeout(() => this.tick(), nearest - now + 5);
    this.timer.unref();
  }

  tick(): void {
    const now = this.now();
    for (const row of this.enabled()) {
      if (row.next_run_at! > now) {
        this.warn(row, now);
        continue;
      }
      // Written down first, so a crash can not run the same thing twice.
      const next = nextRun(JSON.parse(row.repeat) as Schedule['repeat'], now, row.next_run_at!, this.options.timeZone);
      this.options.db.prepare('UPDATE schedules SET next_run_at = ? WHERE id = ?').run(next, row.id);
      if (now - row.next_run_at! > MISSED_AFTER_MS) this.finish(row, now, MISSED, true);
      else void this.run(row, now);
    }
    this.plan();
  }

  private warn(row: Row, now: number): void {
    const { servers, log } = this.options;
    const run = row.next_run_at!;
    let sent = this.warned.get(row.id);
    if (sent?.run !== run) {
      sent = { run, minutes: new Set() };
      this.warned.set(row.id, sent);
    }
    for (const minutes of warnings(row)) {
      const at = run - minutes * MINUTE_MS;
      if (now < at || now > at + WARNING_GRACE_MS || sent.minutes.has(minutes)) continue;
      sent.minutes.add(minutes);
      // Unknown is not empty, so then the warning is sent.
      if (servers.process(row.server_id)?.state !== 'running' || servers.onlineCount(row.server_id) === 0) continue;
      const text = `The server restarts in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
      servers
        .command(row.server_id, `tellraw @a ${JSON.stringify({ text, color: 'gold' })}`)
        .catch((error: unknown) => log(`Could not warn players of ${row.server_id}: ${errorMessage(error)}`));
    }
  }

  private async run(row: Row, now: number): Promise<void> {
    try {
      const result = await this.perform(row);
      if (result !== WAS_OFF && result !== WAS_ASLEEP && row.action !== 'backup' && row.action !== 'check-updates') this.record(row);
      this.finish(row, now, result, true);
    } catch (error) {
      this.finish(row, now, errorMessage(error), false);
    }
  }

  private async perform(row: Row): Promise<string> {
    const { servers, backups, mods, store } = this.options;
    const id = row.server_id;
    if (row.action === 'backup') return backups.scheduled(id);
    if (row.action === 'check-updates') {
      const count = await mods.check(id);
      return count === 0 ? 'Everything is up to date.' : count === 1 ? '1 update is available.' : `${count} updates are available.`;
    }
    await this.whenIdle(id);
    const isUp = servers.isUp(id);
    const isAsleep = !isUp && store.get(id).asleep;
    switch (row.action) {
      case 'restart': {
        if (!isUp) return isAsleep ? WAS_ASLEEP : WAS_OFF;
        const before = servers.process(id)?.startedAt;
        await this.untilRunning(id, before ?? null, await servers.restart(id));
        return 'Restarted.';
      }
      case 'start': {
        if (isUp) return 'It was already running.';
        await this.untilRunning(id, null, await servers.start(id));
        return 'Started.';
      }
      case 'stop': {
        if (!isUp && !isAsleep) return 'It was already off.';
        await servers.stop(id);
        if ((await servers.waitFor(id, () => !servers.isUp(id), STOP_LIMIT_MS)) === null) throw conflict('The server did not stop in time.');
        return 'Stopped.';
      }
      case 'command':
        if (!isUp) return isAsleep ? WAS_ASLEEP : WAS_OFF;
        await servers.command(id, row.command);
        return 'Sent.';
    }
  }

  private async whenIdle(serverId: string): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(conflict('The server was busy for too long.', 'busy')), BUSY_LIMIT_MS);
      timer.unref();
    });
    try {
      await Promise.race([this.options.jobs.whenIdle(serverId), limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async untilRunning(id: string, before: number | null, jobId: string | null): Promise<void> {
    const { servers, jobs } = this.options;
    if (jobId !== null) await jobs.finished(jobId);
    const isNew = () => (servers.process(id)?.startedAt ?? null) !== before;
    const state = await servers.waitFor(id, (current) => (isNew() && current === 'running') || current === 'crashed', START_LIMIT_MS);
    if (state !== 'running') throw conflict(state === null ? 'The server did not start in time.' : 'The server crashed while starting.');
  }

  private record(row: Row): void {
    const server = this.options.store.find(row.server_id);
    const summary = { restart: 'Restarted the server', start: 'Started the server', stop: 'Stopped the server', command: `Ran ${row.command}`, backup: '', 'check-updates': '' }[row.action];
    if (server) this.options.audit.record(WHO, { id: server.id, name: server.name }, `schedule.${row.action}`, summary);
  }

  private finish(row: Row, at: number, result: string, ok: boolean): void {
    const { db, log, servers } = this.options;
    if (!db.open) return;
    if (!ok) log(`The schedule "${row.action}" of ${row.server_id} failed: ${result}`);
    db.prepare('UPDATE schedules SET last_run_at = ?, last_result = ?, last_ok = ? WHERE id = ?').run(at, result, ok ? 1 : 0, row.id);
    servers.touch();
  }
}

const warnings = (row: Row) => (row.action === 'restart' ? (JSON.parse(row.warn_minutes) as number[]) : []);

function columns(body: Body): [string, string, string, string, number] {
  const warnMinutes = [...new Set(body.warnMinutes)].sort((a, b) => b - a);
  if (/[\p{Cc}\u2028\u2029]/u.test(body.command)) throw badRequest('A command has to be one line.');
  return [body.action, body.action === 'command' ? body.command : '', JSON.stringify(body.repeat), JSON.stringify(body.action === 'restart' ? warnMinutes : []), body.enabled ? 1 : 0];
}

function toSchedule(row: Row): Schedule {
  return {
    id: row.id,
    action: row.action,
    command: row.command,
    repeat: JSON.parse(row.repeat) as Schedule['repeat'],
    warnMinutes: JSON.parse(row.warn_minutes) as number[],
    enabled: row.enabled === 1,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastResult: row.last_result,
    lastOk: row.last_ok === null ? null : row.last_ok === 1,
  };
}
