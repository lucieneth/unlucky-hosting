import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { Device, Grant, GrantRole, Role, User } from '../shared/api.ts';
import type { Db } from './db.ts';
import { ApiError, badRequest, conflict, notFound } from './errors.ts';

const SESSION_MS = 30 * 24 * 60 * 60_000;
const INVITE_MS = 7 * 24 * 60 * 60_000;
const SEEN_INTERVAL_MS = 60_000;
const SCRYPT = { N: 2 ** 15, r: 8, p: 1 };

export interface SessionUser {
  id: number;
  name: string;
  isAdmin: boolean;
  sessionId: number;
}

interface UserRow {
  id: number;
  name: string;
  password: string | null;
  is_admin: number;
  created_at: number;
}

function derive(password: string, salt: Buffer, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, 32, { ...options, maxmem: 128 * 1024 * 1024 }, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}

/** Format: scrypt$N$r$p$salt$hash. The parameters are stored so they can be raised later. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, N, r, p, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const key = await derive(password, Buffer.from(salt, 'base64'), { N: Number(N), r: Number(r), p: Number(p) });
  const expected = Buffer.from(hash, 'base64');
  return key.length === expected.length && timingSafeEqual(key, expected);
}

const newToken = () => randomBytes(32).toString('base64url');
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** Counts attempts per key in a sliding window. Kept in memory on purpose, a restart clears it. */
export class AttemptLimiter {
  private readonly attempts = new Map<string, number[]>();
  private readonly limit: number;
  private readonly windowMs: number;

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  /** Records an attempt and returns how long to wait when there were too many, else 0. */
  take(key: string, now = Date.now()): number {
    if (this.attempts.size > 10_000) this.prune(now);
    const recent = (this.attempts.get(key) ?? []).filter((at) => now - at < this.windowMs);
    if (recent.length >= this.limit) {
      this.attempts.set(key, recent);
      return recent[0]! + this.windowMs - now;
    }
    recent.push(now);
    this.attempts.set(key, recent);
    return 0;
  }

  reset(key: string): void {
    this.attempts.delete(key);
  }

  private prune(now: number): void {
    for (const [key, times] of this.attempts) if (times.every((at) => now - at >= this.windowMs)) this.attempts.delete(key);
  }
}

function tooMany(waitMs: number): ApiError {
  const minutes = Math.max(1, Math.ceil(waitMs / 60_000));
  return new ApiError(429, 'too-many-attempts', `Too many attempts. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`);
}

export class Accounts {
  private readonly db: Db;
  private readonly perAccount = new AttemptLimiter(5, 15 * 60_000);
  private readonly perAddress = new AttemptLimiter(20, 15 * 60_000);
  private setupCode: string | null = null;
  /** Checked for unknown names so they take as long as real ones. */
  private readonly dummyHash = hashPassword(newToken());

  constructor(db: Db) {
    this.db = db;
  }

  // First admin

  needsSetup(): boolean {
    return !this.db.prepare('SELECT 1 FROM users WHERE is_admin = 1 AND password IS NOT NULL').get();
  }

  /** Creates the one-time code for the first admin. It only exists in memory and in the container log. */
  createSetupCode(): string {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const pick = () => Array.from({ length: 5 }, () => alphabet[randomInt(alphabet.length)]).join('');
    this.setupCode = `${pick()}-${pick()}`;
    return this.setupCode;
  }

  async setup(code: string, name: string, password: string, ip: string): Promise<number> {
    const wait = this.perAddress.take(ip);
    if (wait) throw tooMany(wait);
    if (!this.needsSetup() || !this.setupCode) throw conflict('The first admin already exists. Sign in instead.', 'already-set-up');
    const given = Buffer.from(hashToken(code.trim().toUpperCase()));
    if (!timingSafeEqual(given, Buffer.from(hashToken(this.setupCode)))) {
      throw badRequest('That code is not right. Find it in the container log.', 'wrong-code');
    }
    const hash = await hashPassword(password);
    // Checked again because hashing takes a moment.
    if (!this.needsSetup() || !this.setupCode) throw conflict('The first admin already exists. Sign in instead.', 'already-set-up');
    this.setupCode = null;
    return Number(
      this.db.prepare('INSERT INTO users (name, password, is_admin, created_at) VALUES (?, ?, 1, ?)').run(name, hash, Date.now()).lastInsertRowid,
    );
  }

  // Signing in

  async login(name: string, password: string, ip: string): Promise<number> {
    const key = name.trim().toLowerCase();
    const wait = Math.max(this.perAddress.take(ip), this.perAccount.take(key));
    if (wait) throw tooMany(wait);
    const user = this.db.prepare('SELECT * FROM users WHERE name = ?').get(name.trim()) as UserRow | undefined;
    const correct = await verifyPassword(password, user?.password ?? (await this.dummyHash));
    if (!user?.password || !correct) throw new ApiError(401, 'wrong-login', 'The name or password is not right.');
    this.perAccount.reset(key);
    return user.id;
  }

  createSession(userId: number, device: string, ip: string): string {
    const token = newToken();
    const now = Date.now();
    this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
    this.db
      .prepare('INSERT INTO sessions (token_hash, user_id, device, ip, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(hashToken(token), userId, device, ip, now, now, now + SESSION_MS);
    return token;
  }

  findSession(token: string, now = Date.now()): SessionUser | null {
    const row = this.db
      .prepare(
        `SELECT sessions.id AS sessionId, sessions.last_seen_at AS seen, users.id, users.name, users.is_admin AS isAdmin
         FROM sessions JOIN users ON users.id = sessions.user_id
         WHERE sessions.token_hash = ? AND sessions.expires_at > ?`,
      )
      .get(hashToken(token), now) as { sessionId: number; seen: number; id: number; name: string; isAdmin: number } | undefined;
    if (!row) return null;
    if (now - row.seen > SEEN_INTERVAL_MS) {
      this.db.prepare('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?').run(now, now + SESSION_MS, row.sessionId);
    }
    return { id: row.id, name: row.name, isAdmin: row.isAdmin === 1, sessionId: row.sessionId };
  }

  devices(user: SessionUser): Device[] {
    const rows = this.db
      .prepare(
        `SELECT id, device, ip, created_at AS createdAt, last_seen_at AS lastSeenAt FROM sessions
         WHERE user_id = ? AND expires_at > ? ORDER BY last_seen_at DESC`,
      )
      .all(user.id, Date.now()) as Omit<Device, 'current'>[];
    return rows.map((row) => ({ ...row, current: row.id === user.sessionId }));
  }

  /** Only ever removes the user's own session. */
  removeSession(userId: number, sessionId: number): boolean {
    return this.db.prepare('DELETE FROM sessions WHERE id = ? AND user_id = ?').run(sessionId, userId).changes > 0;
  }

  async changePassword(user: SessionUser, current: string, password: string): Promise<void> {
    const wait = this.perAccount.take(user.name.toLowerCase());
    if (wait) throw tooMany(wait);
    const row = this.userRow(user.id);
    if (!row.password || !(await verifyPassword(current, row.password))) {
      throw badRequest('The current password is not right.', 'wrong-password');
    }
    this.perAccount.reset(user.name.toLowerCase());
    this.db.prepare('UPDATE users SET password = ? WHERE id = ?').run(await hashPassword(password), user.id);
    this.db.prepare('DELETE FROM sessions WHERE user_id = ? AND id <> ?').run(user.id, user.sessionId);
  }

  // Invitations

  createInvite(userId: number): { token: string; expiresAt: number } {
    this.userRow(userId);
    const token = newToken();
    const now = Date.now();
    this.db.transaction(() => {
      // A new link replaces the old one.
      this.db.prepare('DELETE FROM invites WHERE user_id = ?').run(userId);
      this.db
        .prepare('INSERT INTO invites (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
        .run(hashToken(token), userId, now, now + INVITE_MS);
    })();
    return { token, expiresAt: now + INVITE_MS };
  }

  checkInvite(token: string, ip: string): { userId: number; name: string; expiresAt: number } {
    const row = this.db
      .prepare(
        `SELECT users.id AS userId, users.name, invites.expires_at AS expiresAt FROM invites JOIN users ON users.id = invites.user_id
         WHERE invites.token_hash = ? AND invites.expires_at > ?`,
      )
      .get(hashToken(token), Date.now()) as { userId: number; name: string; expiresAt: number } | undefined;
    if (!row) {
      const wait = this.perAddress.take(ip);
      if (wait) throw tooMany(wait);
      throw new ApiError(404, 'invalid-invite', 'This link was already used or has expired. Ask for a new one.');
    }
    return row;
  }

  async acceptInvite(token: string, password: string, ip: string): Promise<number> {
    const { userId } = this.checkInvite(token, ip);
    const hash = await hashPassword(password);
    this.db.transaction(() => {
      const used = this.db.prepare('DELETE FROM invites WHERE token_hash = ?').run(hashToken(token)).changes;
      if (used === 0) throw new ApiError(404, 'invalid-invite', 'This link was already used or has expired. Ask for a new one.');
      this.db.prepare('UPDATE users SET password = ? WHERE id = ?').run(hash, userId);
      this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    })();
    return userId;
  }

  // Users

  users(): User[] {
    const grants = this.db.prepare('SELECT user_id AS userId, server_id AS serverId, role FROM grants ORDER BY server_id').all() as (Grant & {
      userId: number;
    })[];
    const rows = this.db
      .prepare(
        `SELECT users.*, (SELECT MAX(last_seen_at) FROM sessions WHERE user_id = users.id) AS lastSeenAt FROM users ORDER BY name COLLATE NOCASE`,
      )
      .all() as (UserRow & { lastSeenAt: number | null })[];
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      isAdmin: row.is_admin === 1,
      status: row.password ? 'active' : 'invited',
      createdAt: row.created_at,
      lastSeenAt: row.lastSeenAt,
      grants: grants.filter((grant) => grant.userId === row.id).map(({ serverId, role }) => ({ serverId, role })),
    }));
  }

  user(id: number): User {
    const user = this.users().find((entry) => entry.id === id);
    if (!user) throw notFound('That account no longer exists.');
    return user;
  }

  createUser(name: string, isAdmin: boolean, grants: Grant[]): number {
    this.assertNameFree(name, null);
    return this.db.transaction(() => {
      const id = Number(
        this.db.prepare('INSERT INTO users (name, is_admin, created_at) VALUES (?, ?, ?)').run(name, isAdmin ? 1 : 0, Date.now()).lastInsertRowid,
      );
      this.setGrants(id, grants);
      return id;
    })();
  }

  updateUser(id: number, changes: { name?: string | undefined; isAdmin?: boolean | undefined; grants?: Grant[] | undefined }): void {
    const row = this.userRow(id);
    this.db.transaction(() => {
      if (changes.name !== undefined) {
        this.assertNameFree(changes.name, id);
        this.db.prepare('UPDATE users SET name = ? WHERE id = ?').run(changes.name, id);
      }
      if (changes.isAdmin !== undefined) {
        if (!changes.isAdmin && row.is_admin) this.assertNotLastAdmin(id);
        this.db.prepare('UPDATE users SET is_admin = ? WHERE id = ?').run(changes.isAdmin ? 1 : 0, id);
      }
      if (changes.grants) this.setGrants(id, changes.grants);
    })();
  }

  deleteUser(id: number): void {
    const row = this.userRow(id);
    if (row.is_admin) this.assertNotLastAdmin(id);
    this.db.prepare('DELETE FROM users WHERE id = ?').run(id);
  }

  /** The role a user has on a server, or null when the server should look like it does not exist. */
  roleFor(user: { id: number; isAdmin: boolean }, serverId: string): Role | null {
    if (user.isAdmin) return this.db.prepare('SELECT 1 FROM servers WHERE id = ?').get(serverId) ? 'admin' : null;
    const row = this.db.prepare('SELECT role FROM grants WHERE user_id = ? AND server_id = ?').get(user.id, serverId) as
      | { role: GrantRole }
      | undefined;
    return row?.role ?? null;
  }

  private setGrants(userId: number, grants: Grant[]): void {
    this.db.prepare('DELETE FROM grants WHERE user_id = ?').run(userId);
    for (const grant of grants) {
      if (!this.db.prepare('SELECT 1 FROM servers WHERE id = ?').get(grant.serverId)) throw notFound('One of the servers no longer exists.');
      this.db.prepare('INSERT OR REPLACE INTO grants (user_id, server_id, role) VALUES (?, ?, ?)').run(userId, grant.serverId, grant.role);
    }
  }

  private userRow(id: number): UserRow {
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
    if (!row) throw notFound('That account no longer exists.');
    return row;
  }

  private assertNameFree(name: string, exceptId: number | null): void {
    const row = this.db.prepare('SELECT id FROM users WHERE name = ?').get(name) as { id: number } | undefined;
    if (row && row.id !== exceptId) throw conflict(`The name ${name} is already taken. Pick another one.`, 'name-taken');
  }

  private assertNotLastAdmin(id: number): void {
    const others = this.db.prepare('SELECT 1 FROM users WHERE is_admin = 1 AND password IS NOT NULL AND id <> ?').get(id);
    if (!others) throw conflict('This is the only admin. Make someone else an admin first.', 'last-admin');
  }
}
