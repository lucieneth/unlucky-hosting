import { randomBytes } from 'node:crypto';
import type { DnsAddress, DnsStatus, ServerDns, ServerDnsBody, DnsOptionsBody } from '../shared/api.ts';
import type { Audit } from './audit.ts';
import { Cloudflare, CloudflareError, type DnsRecord, type Zone } from './cloudflare.ts';
import type { Db, KeyValue } from './db.ts';
import { ApiError, badRequest, conflict, errorMessage } from './errors.ts';
import type { Servers } from './servers.ts';
import type { ServerRecord, ServerStore } from './store.ts';
import { USER_AGENT } from './version.ts';

const TICK_MS = 15_000;
const PUBLIC_IP_MS = 5 * 60_000;
const RETRY_MS = 5 * 60_000;
const OUTAGE_RETRY_MS = 60_000;
/** Once a day everything is written again, in case somebody changed it in Cloudflare. */
const FULL_MS = 24 * 3_600_000;
const WHO = 'Unlucky Hosting';
const KEY = 'dns';
const MARK_KEY = 'dns-mark';

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

interface Connection {
  token: string;
  zoneId: string;
  zoneName: string;
  privateIp: string | null;
  tailscaleIp: string | null;
  defaultAddress: DnsAddress;
  /** Servers created after this moment get an address by themselves. Null when that is off. */
  autoSince: number | null;
}

interface Choice {
  server_id: string;
  subdomain: string;
  address: DnsAddress;
  enabled: number;
}

interface Tracked {
  server_id: string;
  type: 'A' | 'SRV';
  record_id: string;
  name: string;
  content: string;
}

interface Options {
  db: Db;
  kv: KeyValue;
  store: ServerStore;
  servers: Servers;
  audit: Audit;
  log: (message: string) => void;
  now?: () => number;
}

const contentOf = (record: DnsRecord) => (record.type === 'A' ? record.ip : `${record.port} ${record.target}`);

/** Null unless the text is an IPv4 address. */
function octets(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4 || !parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) < 256)) return null;
  return parts.map(Number);
}
function isPrivate(ip: string): boolean {
  const [a, b] = octets(ip) ?? [];
  return a === 10 || (a === 172 && b! >= 16 && b! < 32) || (a === 192 && b === 168);
}
function isTailscale(ip: string): boolean {
  const [a, b] = octets(ip) ?? [];
  return a === 100 && b! >= 64 && b! < 128;
}

/** How this machine looks from the internet. */
async function publicIp(): Promise<string | null> {
  for (const [url, pattern] of [
    ['https://1.1.1.1/cdn-cgi/trace', /^ip=(.+)$/m],
    ['https://api.ipify.org', /^(.+)$/],
  ] as const) {
    try {
      const response = await fetch(url, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(10_000) });
      const ip = pattern.exec((await response.text()).trim())?.[1]?.trim();
      if (response.ok && ip && octets(ip) && !isPrivate(ip) && !isTailscale(ip)) return ip;
    } catch {
      // The other service may answer.
    }
  }
  return null;
}

/**
 * Keeps DNS records in Cloudflare the same as the servers here.
 *
 * It compares what should exist with the records it made, so nothing has to tell it about a new port,
 * a deleted server or a new public address. It only ever touches records it made itself.
 */
export class Dns {
  private readonly options: Options;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private publicAddress: { ip: string | null; checkedAt: number } = { ip: null, checkedAt: 0 };
  /** Trouble with Cloudflare itself, not with one server. */
  private outage: { message: string; until: number } | null = null;
  private readonly problems = new Map<string, { wanted: string; message: string; until: number }>();
  private lastFull = 0;
  private closed = false;

  constructor(options: Options) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  start(): void {
    this.timer = setInterval(() => void this.sync(false), TICK_MS);
    void this.sync(false);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    await this.queue;
  }

  // Connecting

  private connection(): Connection | null {
    return this.options.kv.get<Connection>(KEY);
  }

  private required(): Connection {
    const connection = this.connection();
    if (!connection) throw conflict('Cloudflare is not connected yet.', 'dns-not-connected');
    return connection;
  }

  /** Recognizes our records even after the application was disconnected and connected again. */
  private mark(): string {
    let mark = this.options.kv.get<string>(MARK_KEY);
    if (!mark) {
      mark = randomBytes(4).toString('hex');
      this.options.kv.set(MARK_KEY, mark);
    }
    return `Managed by Unlucky Hosting (${mark})`;
  }

  async zones(token: string): Promise<Zone[]> {
    const zones = await toPeople(new Cloudflare(token).zones());
    if (zones.length === 0) throw badRequest('The token works, but it sees no domain. Give it the permission Zone → Zone → Read and include your domain.', 'dns-no-zones');
    return zones;
  }

  async connect(token: string, zoneId: string): Promise<string> {
    return this.exclusive(async () => {
      const old = this.connection();
      const zone = (await this.zones(token)).find((one) => one.id === zoneId);
      if (!zone) throw badRequest('The token does not see that domain.');
      if (old && old.zoneId !== zoneId) throw conflict(`Disconnect ${old.zoneName} first.`, 'dns-connected');
      // The token must also see the records, not only the domain.
      await toPeople(new Cloudflare(token).recordsNamed(zoneId, zone.name));
      const fresh: Connection = old ?? { token, zoneId, zoneName: zone.name, privateIp: null, tailscaleIp: null, defaultAddress: 'public', autoSince: this.now() };
      this.options.kv.set(KEY, { ...fresh, token });
      this.forgetProblems();
      await this.refreshPublicIp(true);
      return zone.name;
    });
  }

  async disconnect(removeRecords: boolean): Promise<string> {
    return this.exclusive(async () => {
      const connection = this.required();
      if (removeRecords) {
        for (const record of this.tracked()) await toPeople(this.removeRecord(connection, record));
      }
      this.options.db.prepare('DELETE FROM dns_records').run();
      this.options.db.prepare('DELETE FROM dns_servers').run();
      this.options.kv.set(KEY, null);
      this.forgetProblems();
      this.options.servers.touch();
      return connection.zoneName;
    });
  }

  async setOptions(wanted: DnsOptionsBody): Promise<void> {
    await this.exclusive(async () => {
      const connection = this.required();
      const { privateIp, tailscaleIp, defaultAddress, automatic } = wanted;
      if (privateIp !== null && !isPrivate(privateIp)) throw badRequest('A private address starts with 192.168, 10 or 172.16 to 172.31.', 'private-ip');
      if (tailscaleIp !== null && !isTailscale(tailscaleIp)) throw badRequest('A Tailscale address is between 100.64.0.0 and 100.127.255.255.', 'tailscale-ip');
      const next: Connection = { ...connection, privateIp, tailscaleIp, defaultAddress, autoSince: automatic ? (connection.autoSince ?? this.now()) : null };
      this.assertAddress(next, defaultAddress);
      for (const choice of this.choices()) if (choice.enabled) this.assertAddress(next, choice.address);
      this.options.kv.set(KEY, next);
      this.forgetProblems();
    });
    await this.sync(true);
  }

  private assertAddress(connection: Connection, address: DnsAddress): void {
    if (address === 'private' && !connection.privateIp) throw badRequest('Fill in the private IP address in Settings, Addresses first.', 'private-ip');
    if (address === 'tailscale' && !connection.tailscaleIp) throw badRequest('Fill in the Tailscale IP address in Settings, Addresses first.', 'tailscale-ip');
  }

  // What people see

  status(): DnsStatus {
    const connection = this.connection();
    if (!connection) return { zone: null, publicIp: null, privateIp: null, tailscaleIp: null, defaultAddress: 'public', automatic: true, problem: null, servers: [] };
    return {
      zone: connection.zoneName,
      publicIp: this.publicAddress.ip,
      privateIp: connection.privateIp,
      tailscaleIp: connection.tailscaleIp,
      defaultAddress: connection.defaultAddress,
      automatic: connection.autoSince !== null,
      problem: this.outage?.message ?? null,
      servers: this.options.store.list().map((server) => ({ id: server.id, name: server.name, dns: this.server(server.id) })),
    };
  }

  server(id: string): ServerDns {
    const server = this.options.store.get(id);
    const connection = this.connection();
    if (!connection) return { zone: null, enabled: false, subdomain: '', address: 'public', ip: null, state: 'off', problem: null };
    const choice = this.choice(id);
    const enabled = choice?.enabled === 1;
    const address = choice?.address ?? connection.defaultAddress;
    const problem = enabled ? (this.problems.get(id)?.message ?? this.outage?.message ?? null) : null;
    const isDone = enabled && !this.needsWork(connection, choice);
    return {
      zone: connection.zoneName,
      enabled,
      subdomain: choice?.subdomain ?? this.freeSubdomain(server),
      address,
      ip: this.ip(connection, address),
      state: !enabled ? 'off' : isDone ? 'ready' : problem ? 'failed' : 'waiting',
      problem: isDone ? null : problem,
    };
  }

  /** Returns what to write into the history, or null when nothing changed. */
  async setServer(id: string, wanted: ServerDnsBody): Promise<string | null> {
    const summary = await this.exclusive(async () => {
      const connection = this.required();
      const old = this.choice(id);
      this.options.store.get(id);
      const subdomain = wanted.subdomain.toLowerCase();
      if (wanted.enabled) {
        if (!subdomain.split('.').every((label) => LABEL.test(label)) || `_minecraft._tcp.${subdomain}.${connection.zoneName}`.length > 253) {
          throw badRequest('Use only letters, numbers and dashes, for example smp.', 'subdomain');
        }
        const other = this.choices().find((choice) => choice.enabled && choice.server_id !== id && choice.subdomain === subdomain);
        if (other) throw conflict(`${this.options.store.find(other.server_id)?.name ?? other.server_id} already uses that name.`, 'subdomain-taken');
        this.assertAddress(connection, wanted.address);
      }
      if (old && old.enabled === Number(wanted.enabled) && old.subdomain === subdomain && old.address === wanted.address) return null;
      if (!old && !wanted.enabled) return null;
      this.saveChoice(id, subdomain, wanted.address, wanted.enabled);
      this.problems.delete(id);
      return wanted.enabled ? `Set the address to ${subdomain}.${connection.zoneName} (${wanted.address})` : 'Turned off the automatic address';
    });
    await this.sync(false, true);
    return summary;
  }

  // Keeping the records right

  /** Never throws. What went wrong is part of the status. */
  sync(full: boolean, now = full): Promise<void> {
    return this.exclusive(async () => {
      if (this.closed) return;
      try {
        await this.run(full, now);
      } catch (error) {
        this.options.log(`Could not update DNS records: ${errorMessage(error)}`);
      }
    });
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => {});
    return result;
  }

  private async run(full: boolean, retryNow: boolean): Promise<void> {
    const connection = this.connection();
    if (!connection) return;
    if (retryNow) this.forgetProblems();
    this.addNewServers(connection);
    await this.refreshPublicIp(full);
    if (this.outage && this.now() < this.outage.until) return;
    const everything = full || this.now() - this.lastFull > FULL_MS;

    let didChange = false;
    try {
      const choices = new Map(this.choices().filter((choice) => choice.enabled).map((choice) => [choice.server_id, choice]));
      for (const record of this.tracked()) {
        const choice = choices.get(record.server_id);
        const isWanted = choice && (record.type === 'A' || this.options.store.gamePort(choice.server_id) !== null);
        if (isWanted) continue;
        await this.removeRecord(connection, record);
        if (record.type === 'A') this.history(record.server_id, 'dns.remove', `Removed the address ${record.name}`);
        didChange = true;
      }
      for (const choice of choices.values()) {
        if (await this.syncServer(connection, choice, everything)) didChange = true;
      }
      this.outage = null;
      if (everything) this.lastFull = this.now();
    } catch (error) {
      if (!(error instanceof CloudflareError)) throw error;
      this.outage = { message: error.kind === 'unreachable' ? `${error.message} It will be tried again.` : error.message, until: this.now() + OUTAGE_RETRY_MS };
      this.options.log(`DNS records are waiting: ${error.message}`);
    }
    if (didChange) this.options.servers.touch();
  }

  private async syncServer(connection: Connection, choice: Choice, everything: boolean): Promise<boolean> {
    const id = choice.server_id;
    const records = this.wanted(connection, choice);
    if (!records) {
      const message = choice.address === 'public' ? 'The public address of this machine could not be found out yet.' : `The ${choice.address} address is not set.`;
      this.problems.set(id, { wanted: '', message, until: 0 });
      return false;
    }
    if (!everything && !this.needsWork(connection, choice)) {
      this.problems.delete(id);
      return false;
    }
    const wanted = JSON.stringify(records);
    const failed = this.problems.get(id);
    if (failed && failed.wanted === wanted && this.now() < failed.until) return false;

    let didChange = false;
    try {
      for (const record of records) if (await this.write(connection, id, record, everything)) didChange = true;
      this.problems.delete(id);
    } catch (error) {
      if (!(error instanceof ApiError || (error instanceof CloudflareError && (error.kind === 'refused' || error.kind === 'gone')))) throw error;
      this.problems.set(id, { wanted, message: error.message, until: this.now() + RETRY_MS });
    }
    return didChange;
  }

  /** Makes one record right. Returns whether it was different. */
  private async write(connection: Connection, serverId: string, record: DnsRecord, everything: boolean): Promise<boolean> {
    const cloudflare = new Cloudflare(connection.token);
    const content = contentOf(record);
    const old = this.tracked().find((one) => one.server_id === serverId && one.type === record.type);
    const isSame = old?.name === record.name && old.content === content;
    if (old && isSame && !everything) return false;

    let recordId = old?.record_id ?? null;
    if (old?.name !== record.name) {
      const found = await this.sameName(cloudflare, connection.zoneId, record);
      if (found !== null) {
        // Left from an earlier connection, or its creation was cut off before the answer came.
        if (recordId !== null) await cloudflare.delete(connection.zoneId, recordId);
        recordId = found;
      }
    }
    if (recordId !== null) {
      try {
        await cloudflare.change(connection.zoneId, recordId, record, this.mark());
      } catch (error) {
        if (!(error instanceof CloudflareError && error.kind === 'gone')) throw error;
        if (old) this.forget(old);
        // Somebody deleted it in Cloudflare and may have put their own record there.
        recordId = await this.sameName(cloudflare, connection.zoneId, record);
        if (recordId !== null) await cloudflare.change(connection.zoneId, recordId, record, this.mark());
      }
    }
    recordId ??= await cloudflare.create(connection.zoneId, record, this.mark());
    this.options.db
      .prepare('INSERT OR REPLACE INTO dns_records (server_id, type, record_id, name, content) VALUES (?, ?, ?, ?, ?)')
      .run(serverId, record.type, recordId, record.name, content);
    if (isSame) return false;
    if (record.type === 'A') {
      if (old?.name !== record.name) this.options.store.update(serverId, { playerAddress: record.name });
      this.history(serverId, 'dns.set', `Pointed ${record.name} to ${record.ip}`);
    }
    return true;
  }

  /** The id of our own forgotten record with this name, or null. A record of somebody else is never overwritten. */
  private async sameName(cloudflare: Cloudflare, zoneId: string, record: DnsRecord): Promise<string | null> {
    const types = record.type === 'A' ? ['A', 'AAAA', 'CNAME'] : ['SRV', 'CNAME'];
    const found = (await cloudflare.recordsNamed(zoneId, record.name)).filter((one) => types.includes(one.type));
    const tracked = new Set(this.tracked().map((one) => one.record_id));
    const own = found.filter((one) => one.type === record.type && one.comment === this.mark() && !tracked.has(one.id));
    if (found.length > own.length) {
      throw conflict(`Cloudflare already has a record called ${record.name}. Choose another name, or delete that record in Cloudflare.`, 'dns-taken');
    }
    return own[0]?.id ?? null;
  }

  private async removeRecord(connection: Connection, record: Tracked): Promise<void> {
    await new Cloudflare(connection.token).delete(connection.zoneId, record.record_id);
    this.forget(record);
    const server = this.options.store.find(record.server_id);
    if (server && record.type === 'A' && server.playerAddress === record.name) this.options.store.update(server.id, { playerAddress: '' });
  }

  private addNewServers(connection: Connection): void {
    if (connection.autoSince === null) return;
    for (const server of this.options.store.list()) {
      if (server.createdAt < connection.autoSince || this.choice(server.id)) continue;
      const typed = server.playerAddress.toLowerCase();
      const ending = `.${connection.zoneName}`;
      const prefix = typed.endsWith(ending) ? typed.slice(0, -ending.length) : '';
      const isTaken = this.choices().some((choice) => choice.subdomain === prefix);
      const useTyped = prefix !== '' && !isTaken && prefix.split('.').every((label) => LABEL.test(label));
      // An address on another domain was typed on purpose, so it stays.
      this.saveChoice(server.id, useTyped ? prefix : this.freeSubdomain(server), connection.defaultAddress, typed === '' || useTyped);
    }
  }

  private async refreshPublicIp(force: boolean): Promise<void> {
    if (!force && this.now() - this.publicAddress.checkedAt < PUBLIC_IP_MS) return;
    const isUsed = this.connection()?.defaultAddress === 'public' || this.choices().some((choice) => choice.enabled && choice.address === 'public');
    if (!isUsed && !force) return;
    // When nobody answers, the last known address is still the best guess.
    this.publicAddress = { ip: (await publicIp()) ?? this.publicAddress.ip, checkedAt: this.now() };
  }

  // Small things

  private ip(connection: Connection, address: DnsAddress): string | null {
    if (address === 'public') return this.publicAddress.ip;
    return address === 'private' ? connection.privateIp : connection.tailscaleIp;
  }

  /** Null while the IP address is not known. */
  private wanted(connection: Connection, choice: Choice): DnsRecord[] | null {
    const ip = this.ip(connection, choice.address);
    if (ip === null) return null;
    const name = `${choice.subdomain}.${connection.zoneName}`;
    const port = this.options.store.gamePort(choice.server_id);
    const records: DnsRecord[] = [{ type: 'A', name, ip }];
    // Thanks to this one, players do not have to type the port.
    if (port !== null) records.push({ type: 'SRV', name: `_minecraft._tcp.${name}`, port, target: name });
    return records;
  }

  private needsWork(connection: Connection, choice: Choice): boolean {
    const records = this.wanted(connection, choice);
    if (!records) return true;
    const tracked = this.tracked().filter((one) => one.server_id === choice.server_id);
    return records.some((record) => !tracked.some((one) => one.type === record.type && one.name === record.name && one.content === contentOf(record)));
  }

  private freeSubdomain(server: ServerRecord): string {
    const base = server.id.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 50).replace(/^-+|-+$/g, '') || 'server';
    const taken = new Set(this.choices().filter((choice) => choice.server_id !== server.id).map((choice) => choice.subdomain));
    for (let number = 1; ; number++) {
      const name = number === 1 ? base : `${base}-${number}`;
      if (!taken.has(name)) return name;
    }
  }

  private forgetProblems(): void {
    this.outage = null;
    this.problems.clear();
  }

  private choices(): Choice[] {
    return this.options.db.prepare('SELECT * FROM dns_servers').all() as Choice[];
  }

  private choice(id: string): Choice | undefined {
    return this.choices().find((choice) => choice.server_id === id);
  }

  private saveChoice(id: string, subdomain: string, address: DnsAddress, enabled: boolean): void {
    this.options.db.prepare('INSERT OR REPLACE INTO dns_servers (server_id, subdomain, address, enabled) VALUES (?, ?, ?, ?)').run(id, subdomain, address, Number(enabled));
  }

  private tracked(): Tracked[] {
    return this.options.db.prepare('SELECT * FROM dns_records').all() as Tracked[];
  }

  private forget(record: Tracked): void {
    this.options.db.prepare('DELETE FROM dns_records WHERE server_id = ? AND type = ?').run(record.server_id, record.type);
  }

  private history(serverId: string, action: string, summary: string): void {
    this.options.audit.record(WHO, { id: serverId, name: this.options.store.find(serverId)?.name ?? serverId }, action, summary);
  }
}

/** Turns trouble with Cloudflare into an answer for the person who asked. */
async function toPeople<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof CloudflareError)) throw error;
    throw new ApiError(error.kind === 'unreachable' ? 502 : 400, `cloudflare-${error.kind}`, error.message);
  }
}
