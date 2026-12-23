import type { AuditEntry } from '../shared/api.ts';
import type { Db } from './db.ts';

/** Who did what, when and on which server. */
export class Audit {
  private readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  record(userName: string, server: { id: string; name: string } | null, action: string, summary: string): void {
    this.db
      .prepare('INSERT INTO audit (at, user_name, server_id, server_name, action, summary) VALUES (?, ?, ?, ?, ?, ?)')
      .run(Date.now(), userName, server?.id ?? null, server?.name ?? null, action, summary);
  }

  list(filter: { serverId?: string | undefined; before?: number | undefined }, limit = 100): AuditEntry[] {
    return this.db
      .prepare(
        `SELECT id, at, user_name AS userName, server_id AS serverId, server_name AS serverName, action, summary FROM audit
         WHERE (@serverId IS NULL OR server_id = @serverId) AND (@before IS NULL OR id < @before)
         ORDER BY id DESC LIMIT @limit`,
      )
      .all({ serverId: filter.serverId ?? null, before: filter.before ?? null, limit }) as AuditEntry[];
  }
}
