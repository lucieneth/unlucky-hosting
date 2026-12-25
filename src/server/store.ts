import path from 'node:path';
import type { JavaVersion, ServerPort, Software, WhoCanWake } from '../shared/api.ts';
import type { Db } from './db.ts';
import { conflict, notFound } from './errors.ts';
import type { Launch } from './launch.ts';

export interface ServerRecord {
  /** Also the name of its folder. */
  id: string;
  name: string;
  software: Software;
  mcVersion: string | null;
  loaderVersion: string | null;
  java: JavaVersion;
  memoryMb: number;
  launch: Launch;
  jvmArgs: string;
  playerAddress: string;
  /** Changes to server.properties made while the server was running. It would overwrite them when it stops. */
  pendingProperties: Record<string, string>;
  needsRestart: boolean;
  lastStartedAt: number | null;
  backupError: string | null;
  lastBackupAt: number | null;
  backupCheckedAt: number | null;
  backupUnchanged: boolean;
  backupFingerprint: string | null;
  /** How many automatic backups stay. Null means the usual daily and weekly ones. */
  backupKeep: number | null;
  createdAt: number;
  /** Turned off because nobody was there. The app watches the port and starts it again when somebody joins. */
  asleep: boolean;
  /** Minutes without players, 0 means never. */
  sleepAfter: number;
  sleepWake: WhoCanWake;
  /** What the server itself told the server list last, to show the same while it sleeps. */
  sleepStatus: Record<string, unknown> | null;
  /** How long the last starts took, in milliseconds. */
  startTimes: number[];
  wakeError: string | null;
}

/** What a server that the app has just met starts with. */
export const NEW_SERVER = {
  pendingProperties: {},
  needsRestart: false,
  lastStartedAt: null,
  backupError: null,
  lastBackupAt: null,
  backupCheckedAt: null,
  backupUnchanged: false,
  backupFingerprint: null,
  backupKeep: null,
  asleep: false,
  sleepAfter: 10,
  sleepWake: 'known',
  sleepStatus: null,
  startTimes: [],
  wakeError: null,
} satisfies Partial<ServerRecord>;

export interface RegisteredPort extends ServerPort {
  serverId: string;
}

const COLUMNS: Record<keyof ServerRecord, string> = {
  id: 'id',
  name: 'name',
  software: 'software',
  mcVersion: 'mc_version',
  loaderVersion: 'loader_version',
  java: 'java',
  memoryMb: 'memory_mb',
  launch: 'launch',
  jvmArgs: 'jvm_args',
  playerAddress: 'player_address',
  pendingProperties: 'pending_properties',
  needsRestart: 'needs_restart',
  lastStartedAt: 'last_started_at',
  backupError: 'backup_error',
  lastBackupAt: 'last_backup_at',
  backupCheckedAt: 'backup_checked_at',
  backupUnchanged: 'backup_unchanged',
  backupFingerprint: 'backup_fingerprint',
  backupKeep: 'backup_keep',
  createdAt: 'created_at',
  asleep: 'asleep',
  sleepAfter: 'sleep_after',
  sleepWake: 'sleep_wake',
  sleepStatus: 'sleep_status',
  startTimes: 'start_times',
  wakeError: 'wake_error',
};
const KEYS = Object.keys(COLUMNS) as (keyof ServerRecord)[];

function toColumn(value: unknown): unknown {
  if (typeof value === 'boolean') return value ? 1 : 0;
  return typeof value === 'object' && value !== null ? JSON.stringify(value) : value;
}

function fromRow(row: Record<string, unknown>): ServerRecord {
  const record = Object.fromEntries(KEYS.map((key) => [key, row[COLUMNS[key]]])) as unknown as ServerRecord;
  record.launch = JSON.parse(row.launch as string) as Launch;
  record.pendingProperties = JSON.parse(row.pending_properties as string) as Record<string, string>;
  record.needsRestart = row.needs_restart === 1;
  record.backupUnchanged = row.backup_unchanged === 1;
  record.asleep = row.asleep === 1;
  record.sleepStatus = row.sleep_status === null ? null : (JSON.parse(row.sleep_status as string) as Record<string, unknown>);
  record.startTimes = JSON.parse(row.start_times as string) as number[];
  return record;
}

/** Servers and the ports that belong to them. */
export class ServerStore {
  readonly serversDir: string;
  private readonly db: Db;

  constructor(db: Db, serversDir: string) {
    this.db = db;
    this.serversDir = serversDir;
  }

  list(): ServerRecord[] {
    return (this.db.prepare('SELECT * FROM servers ORDER BY name COLLATE NOCASE').all() as Record<string, unknown>[]).map(fromRow);
  }

  find(id: string): ServerRecord | null {
    const row = this.db.prepare('SELECT * FROM servers WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? fromRow(row) : null;
  }

  get(id: string): ServerRecord {
    const record = this.find(id);
    if (!record) throw notFound('That server does not exist.');
    return record;
  }

  dir(id: string): string {
    return path.join(this.serversDir, id);
  }

  add(record: ServerRecord, ports: ServerPort[]): void {
    this.db.transaction(() => {
      this.db
        .prepare(`INSERT INTO servers (${KEYS.map((key) => COLUMNS[key]).join(', ')}) VALUES (${KEYS.map(() => '?').join(', ')})`)
        .run(...KEYS.map((key) => toColumn(record[key])));
      for (const port of ports) this.addPort(record.id, port);
    })();
  }

  update(id: string, changes: Partial<Omit<ServerRecord, 'id' | 'createdAt'>>): void {
    const keys = (Object.keys(changes) as (keyof ServerRecord)[]).filter((key) => changes[key as never] !== undefined);
    if (keys.length === 0) return;
    this.db
      .prepare(`UPDATE servers SET ${keys.map((key) => `${COLUMNS[key]} = ?`).join(', ')} WHERE id = ?`)
      .run(...keys.map((key) => toColumn(changes[key as never])), id);
  }

  remove(id: string): void {
    this.db.prepare('DELETE FROM servers WHERE id = ?').run(id);
  }

  ports(serverId?: string): RegisteredPort[] {
    return this.db
      .prepare(
        `SELECT port, server_id AS serverId, purpose, label FROM server_ports
         WHERE @serverId IS NULL OR server_id = @serverId ORDER BY purpose <> 'game', port`,
      )
      .all({ serverId: serverId ?? null }) as RegisteredPort[];
  }

  /** How many mods or plugins have a newer version. */
  modUpdates(serverId: string): number {
    return this.db.prepare('SELECT count(*) FROM mods WHERE server_id = ? AND latest IS NOT NULL').pluck().get(serverId) as number;
  }

  gamePort(serverId: string): number | null {
    return this.ports(serverId).find((entry) => entry.purpose === 'game')?.port ?? null;
  }

  addPort(serverId: string, entry: ServerPort): void {
    this.assertUnowned(entry.port);
    this.db
      .prepare('INSERT INTO server_ports (port, server_id, purpose, label) VALUES (?, ?, ?, ?)')
      .run(entry.port, serverId, entry.purpose, entry.label);
  }

  changePort(serverId: string, from: number, to: number): void {
    if (from === to) return;
    this.assertUnowned(to);
    this.db.prepare('UPDATE server_ports SET port = ? WHERE port = ? AND server_id = ?').run(to, from, serverId);
  }

  removePort(serverId: string, port: number): boolean {
    return this.db.prepare("DELETE FROM server_ports WHERE port = ? AND server_id = ? AND purpose <> 'game'").run(port, serverId).changes > 0;
  }

  blockedPorts(): number[] {
    return this.db.prepare('SELECT port FROM blocked_ports ORDER BY port').pluck().all() as number[];
  }

  setBlocked(port: number, blocked: boolean): void {
    this.db.prepare(blocked ? 'INSERT OR IGNORE INTO blocked_ports (port) VALUES (?)' : 'DELETE FROM blocked_ports WHERE port = ?').run(port);
  }

  private assertUnowned(port: number): void {
    const owner = this.db
      .prepare('SELECT name FROM servers JOIN server_ports ON servers.id = server_id WHERE port = ?')
      .pluck()
      .get(port) as string | undefined;
    if (owner !== undefined) throw conflict(`Port ${port} already belongs to ${owner}. Pick another one.`, 'port-taken');
  }
}
