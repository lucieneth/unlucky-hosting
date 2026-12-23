import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { ClientMessage, type ConsoleLine, type Job, type ServerMessage } from '../shared/api.ts';
import type { SessionUser } from './accounts.ts';
import { errorMessage } from './errors.ts';
import { API_PREFIX, authorize, checkOrigin, currentUser, sessionToken } from './http.ts';
import type { Services } from './services.ts';

const SERVERS_DELAY_MS = 100;
const CONSOLE_DELAY_MS = 50;
const HEARTBEAT_MS = 30_000;
/** A browser that stopped reading must not fill the memory of the server. */
const MAX_WAITING_BYTES = 8 * 1024 * 1024;
export const CLOSE_SIGNED_OUT = 4401;
const CLOSE_RESTART = 1012;

interface Watch {
  serverId: string;
  /** False until the saved lines are sent. New ones wait in the meantime. */
  ready: boolean;
  waiting: ConsoleLine[];
  timer: NodeJS.Timeout | null;
}

interface Client {
  socket: WebSocket;
  token: string;
  alive: boolean;
  watch: Watch | null;
}

/** Sends live changes. Every message, in both directions, is checked against the current session and role. */
export class LiveUpdates {
  private readonly services: Services;
  private readonly clients = new Set<Client>();
  private serversTimer: NodeJS.Timeout | null = null;
  private heartbeat: NodeJS.Timeout | null = null;

  constructor(services: Services) {
    this.services = services;
    services.servers.on('changed', () => this.serversChanged());
    services.jobs.on('job', (job) => this.jobChanged(job));
    services.supervisor.on('console', (id, lines) => this.consoleLines(id, lines));
    services.supervisor.on('connected', () => {
      for (const client of this.clients) {
        // When the supervisor goes away again, the browser connects anew and asks for the console by itself.
        if (client.watch) this.watch(client, client.watch.serverId).catch(() => client.socket.close(CLOSE_RESTART));
      }
    });
  }

  register(fastify: FastifyInstance): void {
    fastify.get(
      `${API_PREFIX}/ws`,
      {
        websocket: true,
        onRequest: async (request) => {
          checkOrigin(request);
          authorize(this.services.accounts, 'user', currentUser(this.services.accounts, request), undefined);
        },
      },
      (socket, request) => this.connected(socket, sessionToken(request)!.token),
    );
  }

  close(): void {
    if (this.serversTimer) clearTimeout(this.serversTimer);
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const { socket } of this.clients) socket.close(CLOSE_RESTART);
  }

  private connected(socket: WebSocket, token: string): void {
    const client: Client = { socket, token, alive: true, watch: null };
    this.clients.add(client);
    this.heartbeat ??= setInterval(() => this.checkClients(), HEARTBEAT_MS);
    socket.on('pong', () => (client.alive = true));
    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      this.unwatch(client);
      this.clients.delete(client);
      if (this.clients.size === 0 && this.heartbeat) {
        clearInterval(this.heartbeat);
        this.heartbeat = null;
      }
    });
    socket.on('message', (data) => void this.received(client, String(data)));
    this.sendServers(client);
  }

  private async received(client: Client, data: string): Promise<void> {
    const user = this.user(client);
    if (!user) return;
    try {
      const message = ClientMessage.parse(JSON.parse(data));
      if (message.type === 'unwatch-console') {
        this.unwatch(client);
      } else {
        authorize(this.services.accounts, 'operator', user, message.serverId);
        await this.watch(client, message.serverId);
      }
    } catch (error) {
      const known = error as { code?: unknown; status?: unknown };
      const isKnown = typeof known.status === 'number' && typeof known.code === 'string';
      this.send(client, {
        type: 'error',
        code: isKnown ? (known.code as string) : 'invalid',
        message: isKnown ? errorMessage(error) : 'The message is not valid.',
      });
    }
  }

  /** The person behind a connection, or null after the session ended. */
  private user(client: Client): SessionUser | null {
    const user = this.services.accounts.findSession(client.token);
    if (!user) client.socket.close(CLOSE_SIGNED_OUT, 'signed-out');
    return user;
  }

  private maySee(client: Client, serverId: string): boolean {
    const user = this.user(client);
    return user !== null && this.services.accounts.roleFor(user, serverId) !== null;
  }

  private send(client: Client, message: ServerMessage): void {
    if (client.socket.readyState !== client.socket.OPEN) return;
    if (client.socket.bufferedAmount > MAX_WAITING_BYTES) client.socket.terminate();
    else client.socket.send(JSON.stringify(message));
  }

  private serversChanged(): void {
    if (this.clients.size === 0) return;
    this.serversTimer ??= setTimeout(() => {
      this.serversTimer = null;
      for (const client of this.clients) this.sendServers(client);
    }, SERVERS_DELAY_MS);
  }

  private sendServers(client: Client): void {
    const user = this.user(client);
    if (user) this.send(client, { type: 'servers', servers: this.services.servers.list(user) });
  }

  private jobChanged(job: Job): void {
    for (const client of this.clients) {
      const allowed = job.serverId === null ? this.user(client)?.isAdmin : this.maySee(client, job.serverId);
      if (allowed) this.send(client, { type: 'job', job });
    }
  }

  private async watch(client: Client, serverId: string): Promise<void> {
    this.unwatch(client);
    const watch: Watch = { serverId, ready: false, waiting: [], timer: null };
    client.watch = watch;
    const lines = await this.services.supervisor.consoleLines(serverId);
    if (client.watch !== watch) return;
    if (!this.maySee(client, serverId)) return this.unwatch(client);
    this.send(client, { type: 'console-start', serverId, lines });
    const last = lines.at(-1)?.seq ?? 0;
    watch.waiting = watch.waiting.filter((line) => line.seq > last);
    watch.ready = true;
    if (watch.waiting.length > 0) this.flush(client, watch);
  }

  private unwatch(client: Client): void {
    if (client.watch?.timer) clearTimeout(client.watch.timer);
    client.watch = null;
  }

  private consoleLines(serverId: string, lines: ConsoleLine[]): void {
    for (const client of this.clients) {
      const { watch } = client;
      if (watch?.serverId !== serverId) continue;
      watch.waiting.push(...lines);
      if (watch.ready) watch.timer ??= setTimeout(() => this.flush(client, watch), CONSOLE_DELAY_MS);
    }
  }

  private flush(client: Client, watch: Watch): void {
    watch.timer = null;
    if (client.watch !== watch) return;
    if (!this.maySee(client, watch.serverId)) return this.unwatch(client);
    this.send(client, { type: 'console', serverId: watch.serverId, lines: watch.waiting });
    watch.waiting = [];
  }

  private checkClients(): void {
    for (const client of this.clients) {
      if (!client.alive) {
        client.socket.terminate();
      } else if (this.user(client)) {
        client.alive = false;
        client.socket.ping();
      }
    }
  }
}
