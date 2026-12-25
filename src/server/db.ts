import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

export type Db = Database.Database;

/**
 * Only ever add tables and columns with defaults here. After a failed update the version before it
 * runs again, and it has to manage with the newer database.
 */
const MIGRATIONS = [
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password TEXT,
    is_admin INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE sessions (
    id INTEGER PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device TEXT NOT NULL,
    ip TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX sessions_user ON sessions(user_id);

  CREATE TABLE invites (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE servers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    software TEXT NOT NULL,
    mc_version TEXT,
    loader_version TEXT,
    java INTEGER NOT NULL,
    memory_mb INTEGER NOT NULL,
    launch TEXT NOT NULL,
    jvm_args TEXT NOT NULL DEFAULT '',
    player_address TEXT NOT NULL DEFAULT '',
    pending_properties TEXT NOT NULL DEFAULT '{}',
    needs_restart INTEGER NOT NULL DEFAULT 0,
    last_started_at INTEGER,
    backup_error TEXT,
    last_backup_at INTEGER,
    backup_checked_at INTEGER,
    backup_unchanged INTEGER NOT NULL DEFAULT 0,
    backup_fingerprint TEXT,
    created_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE grants (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('operator', 'manager')),
    PRIMARY KEY (user_id, server_id)
  ) STRICT, WITHOUT ROWID;

  -- The primary key is what keeps two servers from sharing a port.
  CREATE TABLE server_ports (
    port INTEGER PRIMARY KEY,
    server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    purpose TEXT NOT NULL,
    label TEXT NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX server_ports_game ON server_ports(server_id) WHERE purpose = 'game';

  CREATE TABLE blocked_ports (port INTEGER PRIMARY KEY) STRICT;

  CREATE TABLE schedules (
    id INTEGER PRIMARY KEY,
    server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    action TEXT NOT NULL,
    command TEXT NOT NULL DEFAULT '',
    repeat TEXT NOT NULL,
    warn_minutes TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    next_run_at INTEGER,
    last_run_at INTEGER,
    last_result TEXT,
    last_ok INTEGER,
    created_at INTEGER NOT NULL
  ) STRICT;

  -- Rows stay after a server is deleted, so its final backup can still be found.
  CREATE TABLE backups (
    id TEXT PRIMARY KEY,
    server_id TEXT NOT NULL,
    server_name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    reason TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    added_bytes INTEGER NOT NULL DEFAULT 0,
    total_bytes INTEGER NOT NULL DEFAULT 0,
    mc_version TEXT
  ) STRICT;
  CREATE INDEX backups_server ON backups(server_id, created_at);

  CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    server_id TEXT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    message TEXT,
    error TEXT,
    data TEXT NOT NULL DEFAULT '{}',
    started_at INTEGER NOT NULL,
    finished_at INTEGER
  ) STRICT;

  CREATE TABLE audit (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    user_name TEXT NOT NULL,
    server_id TEXT,
    server_name TEXT,
    action TEXT NOT NULL,
    summary TEXT NOT NULL
  ) STRICT;
  CREATE INDEX audit_server ON audit(server_id, id);

  CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  `,
  // An older version of the app has to work with this too, so from here on only additions with a default.
  `
  ALTER TABLE servers ADD COLUMN asleep INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE servers ADD COLUMN sleep_after INTEGER NOT NULL DEFAULT 10;
  ALTER TABLE servers ADD COLUMN sleep_wake TEXT NOT NULL DEFAULT 'known';
  ALTER TABLE servers ADD COLUMN sleep_status TEXT;
  ALTER TABLE servers ADD COLUMN start_times TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE servers ADD COLUMN wake_error TEXT;
  `,
  `
  -- What is known about the files in the mods or plugins folder. The folder itself is the truth.
  CREATE TABLE mods (
    server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    file TEXT NOT NULL,
    size INTEGER NOT NULL,
    modified_at INTEGER NOT NULL,
    sha512 TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    name TEXT NOT NULL,
    version TEXT,
    side TEXT,
    source TEXT NOT NULL,
    project_id TEXT,
    version_id TEXT,
    channel TEXT,
    published_at INTEGER,
    icon_url TEXT,
    page_url TEXT,
    identified INTEGER NOT NULL DEFAULT 0,
    latest TEXT,
    PRIMARY KEY (server_id, file)
  ) STRICT;
  ALTER TABLE servers ADD COLUMN mods_checked_at INTEGER;
  `,
  // dns_records has no reference to servers, because a record outlives its server until Cloudflare confirms it is deleted.
  `
  CREATE TABLE dns_servers (
    server_id TEXT PRIMARY KEY REFERENCES servers(id) ON DELETE CASCADE,
    subdomain TEXT NOT NULL,
    address TEXT NOT NULL,
    enabled INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE dns_records (
    server_id TEXT NOT NULL,
    type TEXT NOT NULL,
    record_id TEXT NOT NULL,
    name TEXT NOT NULL,
    content TEXT NOT NULL,
    PRIMARY KEY (server_id, type)
  ) STRICT;
  `,
  `
  ALTER TABLE servers ADD COLUMN backup_keep INTEGER;
  `,
];

export function openDb(file: string): Db {
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  const version = db.pragma('user_version', { simple: true }) as number;
  for (let index = version; index < MIGRATIONS.length; index++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[index]!);
      db.pragma(`user_version = ${index + 1}`);
    })();
  }
  return db;
}

/** Small values that do not deserve a table. */
export class KeyValue {
  private readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  get<T>(key: string): T | null {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as T) : null;
  }

  set(key: string, value: unknown): void {
    this.db
      .prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  }
}
