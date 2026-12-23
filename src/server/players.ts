import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import type { PlayerAction, PlayerEntry, Players } from '../shared/api.ts';
import { ApiError, conflict, notFound } from './errors.ts';
import { readJsonIfExists, writeFileAtomic } from './fs-utils.ts';
import { readProperties, writeProperties } from './properties.ts';
import type { Servers } from './servers.ts';
import { USER_AGENT } from './version.ts';

const FILES = { whitelist: 'whitelist.json', operators: 'ops.json', banned: 'banned-players.json' } as const;
type ListName = keyof typeof FILES;

interface StoredPlayer {
  uuid?: string;
  name?: string;
  level?: number;
  reason?: string;
  [key: string]: unknown;
}

const Profile = z.object({ id: z.string().regex(/^[0-9a-f]{32}$/i), name: z.string() });

const COMMANDS: Record<PlayerAction, (name: string, reason: string) => string> = {
  kick: (name, reason) => `kick ${name} ${reason}`.trim(),
  ban: (name, reason) => `ban ${name} ${reason}`.trim(),
  pardon: (name) => `pardon ${name}`,
  op: (name) => `op ${name}`,
  deop: (name) => `deop ${name}`,
  'whitelist-add': (name) => `whitelist add ${name}`,
  'whitelist-remove': (name) => `whitelist remove ${name}`,
};

const sameName = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();

export function formatUuid(id: string): string {
  return id.toLowerCase().replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

/** Servers that do not check accounts make the id from the name. */
export function offlineUuid(name: string): string {
  const hash = createHash('md5').update(`OfflinePlayer:${name}`).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x30;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  return formatUuid(hash.toString('hex'));
}

/** The form Minecraft writes: 2026-12-24 04:00:00 +0100 */
function minecraftDate(date: Date): string {
  const two = (value: number) => String(value).padStart(2, '0');
  const offset = -date.getTimezoneOffset();
  const zone = `${offset < 0 ? '-' : '+'}${two(Math.floor(Math.abs(offset) / 60))}${two(Math.abs(offset) % 60)}`;
  const day = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  return `${day} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())} ${zone}`;
}

export class PlayerLists {
  private readonly servers: Servers;
  private readonly dir: (id: string) => string;

  constructor(servers: Servers, dir: (id: string) => string) {
    this.servers = servers;
    this.dir = dir;
  }

  private async read(id: string, list: ListName): Promise<StoredPlayer[]> {
    const content = await readJsonIfExists<unknown>(path.join(this.dir(id), FILES[list]));
    return Array.isArray(content) ? (content as StoredPlayer[]) : [];
  }

  private async write(id: string, list: ListName, players: StoredPlayer[]): Promise<void> {
    await writeFileAtomic(path.join(this.dir(id), FILES[list]), `${JSON.stringify(players, null, 2)}\n`);
  }

  async view(id: string): Promise<Players> {
    const [whitelist, operators, banned, properties] = await Promise.all([
      this.read(id, 'whitelist'),
      this.read(id, 'operators'),
      this.read(id, 'banned'),
      readProperties(this.dir(id)),
    ]);
    const entries = (players: StoredPlayer[], detail: (player: StoredPlayer) => string | null): PlayerEntry[] =>
      players
        .filter((player) => typeof player.name === 'string')
        .map((player) => ({ name: player.name!, uuid: player.uuid ?? null, detail: detail(player) }))
        .sort((a, b) => a.name.localeCompare(b.name));
    return {
      online: this.servers.onlineNames(id),
      onlineCount: this.servers.onlineCount(id),
      whitelistEnabled: properties['white-list'] === 'true',
      whitelist: entries(whitelist, () => null),
      operators: entries(operators, (player) => (player.level === undefined ? null : `Level ${player.level}`)),
      banned: entries(banned, (player) => player.reason ?? null),
    };
  }

  async act(id: string, action: PlayerAction, name: string, reason: string): Promise<void> {
    if (this.servers.isUp(id)) {
      await this.servers.command(id, COMMANDS[action](name, reason.replace(/\p{Cc}/gu, ' ')));
      return;
    }
    switch (action) {
      case 'kick':
        throw conflict('The server is off, so nobody is online.', 'not-running');
      case 'ban':
        await this.add(id, 'banned', name, {
          created: minecraftDate(new Date()),
          source: 'Unlucky Hosting',
          expires: 'forever',
          reason: reason || 'Banned by an operator.',
        });
        await this.remove(id, 'whitelist', name);
        return;
      case 'op': {
        const level = Number((await readProperties(this.dir(id)))['op-permission-level'] ?? 4);
        return this.add(id, 'operators', name, { level: level >= 1 && level <= 4 ? level : 4, bypassesPlayerLimit: false });
      }
      case 'whitelist-add':
        return this.add(id, 'whitelist', name, {});
      case 'pardon':
        return this.remove(id, 'banned', name);
      case 'deop':
        return this.remove(id, 'operators', name);
      case 'whitelist-remove':
        return this.remove(id, 'whitelist', name);
    }
  }

  async setWhitelist(id: string, enabled: boolean): Promise<void> {
    await writeProperties(this.dir(id), { 'white-list': String(enabled) });
    if (this.servers.isUp(id)) await this.servers.command(id, `whitelist ${enabled ? 'on' : 'off'}`);
  }

  private async add(id: string, list: ListName, name: string, details: Partial<StoredPlayer>): Promise<void> {
    const players = await this.read(id, list);
    if (players.some((player) => sameName(player.name, name))) return;
    const player = await this.lookUp(id, name);
    await this.write(id, list, [...players.filter(({ uuid }) => uuid !== player.uuid), { ...player, ...details }]);
  }

  private async remove(id: string, list: ListName, name: string): Promise<void> {
    const players = await this.read(id, list);
    const kept = players.filter((player) => !sameName(player.name, name));
    if (kept.length !== players.length) await this.write(id, list, kept);
  }

  private async lookUp(id: string, name: string): Promise<{ uuid: string; name: string }> {
    const known = await readJsonIfExists<StoredPlayer[]>(path.join(this.dir(id), 'usercache.json'));
    const cached = Array.isArray(known) ? known.find((player) => sameName(player.name, name)) : undefined;
    if (cached?.uuid) return { uuid: cached.uuid, name: cached.name! };
    if ((await readProperties(this.dir(id)))['online-mode'] === 'false') return { uuid: offlineUuid(name), name };
    let response: Response;
    try {
      response = await fetch(`https://api.minecraftservices.com/minecraft/profile/lookup/name/${encodeURIComponent(name)}`, {
        headers: { 'user-agent': USER_AGENT },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new ApiError(502, 'mojang', 'Mojang did not answer. Try again, or add the player while the server is running.');
    }
    if (response.status === 404 || response.status === 204) throw notFound(`There is no Minecraft account named ${name}.`);
    const profile = response.ok ? Profile.safeParse(await response.json().catch(() => null)) : null;
    if (!profile?.success) throw new ApiError(502, 'mojang', 'Mojang did not answer. Try again, or add the player while the server is running.');
    return { uuid: formatUuid(profile.data.id), name: profile.data.name };
  }
}
