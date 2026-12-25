import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from './db.ts';

/** What people set up. Times, results and other things that change by themselves are left out. */
const SETTINGS = [
  'SELECT * FROM users ORDER BY id',
  'SELECT * FROM grants ORDER BY user_id, server_id',
  `SELECT id, name, software, mc_version, loader_version, java, memory_mb, launch, jvm_args, player_address, pending_properties,
     sleep_after, sleep_wake, backup_keep FROM servers ORDER BY id`,
  'SELECT * FROM server_ports ORDER BY port',
  'SELECT * FROM blocked_ports ORDER BY port',
  'SELECT id, server_id, action, command, repeat, warn_minutes, enabled FROM schedules ORDER BY id',
  'SELECT * FROM dns_servers ORDER BY server_id',
  "SELECT json_remove(value, '$.token') FROM kv WHERE key = 'dns'",
];

/** Changes only when somebody changes a setting, so the backup disk is not woken up for nothing. */
export function settingsFingerprint(db: Db): string {
  const hash = createHash('sha256');
  for (const query of SETTINGS) hash.update(`${JSON.stringify(db.prepare(query).all())}\n`);
  return hash.digest('hex');
}

/**
 * Makes a copy of the database in its own folder and removes the folder after the work.
 * Backups have no password, so whatever gives access somewhere right away is not in the copy:
 * the Cloudflare token, signed in devices and invite links.
 */
export async function withDatabaseCopy<T>(db: Db, folder: string, name: string, work: () => Promise<T>): Promise<T> {
  const clean = () => rm(folder, { recursive: true, force: true, maxRetries: 5 });
  await clean();
  await mkdir(folder, { recursive: true });
  try {
    const file = path.join(folder, name);
    await db.backup(file);
    const copy = new Database(file);
    try {
      // Everything has to be in the one file.
      copy.pragma('journal_mode = DELETE');
      copy.exec(`
        DELETE FROM sessions;
        DELETE FROM invites;
        DELETE FROM jobs WHERE status = 'running';
        UPDATE kv SET value = json_set(value, '$.token', '') WHERE key = 'dns' AND json_type(value) = 'object';
      `);
      // Writes the file again, because deleted values would otherwise stay in its free space.
      copy.exec('VACUUM');
    } finally {
      copy.close();
    }
    return await work();
  } finally {
    await clean();
  }
}
