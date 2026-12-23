import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { AppConfig } from './config.ts';
import { DEFAULT_SERVER_OPTIONS, ManagedServer, type ManagedServerOptions } from './managed-server.ts';
import { readHostMemory, requiredMemoryMb } from './memory.ts';
import {
  PROTOCOL_VERSION,
  createLineReader,
  type EventMessage,
  type LaunchSpec,
  type Methods,
  type MethodName,
  type RequestMessage,
  type ResponseMessage,
  type SupervisorInfo,
} from './protocol.ts';

const SHUTDOWN_LIMIT_MS = 150_000;
const BOOT_START_LIMIT_MS = 10 * 60_000;

interface SavedServer {
  spec: LaunchSpec;
  desired: 'running' | 'stopped';
}

class RequestError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function isListening(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.connect(socketPath);
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', () => resolve(false));
  });
}

export interface SupervisorDependencies {
  config: AppConfig;
  release: string | null;
  restartWeb: () => void;
  log: (message: string) => void;
  options?: Partial<ManagedServerOptions>;
}

export class Supervisor {
  private readonly servers = new Map<string, ManagedServer>();
  private readonly subscribers = new Set<net.Socket>();
  private readonly connections = new Set<net.Socket>();
  private readonly stateWaiters = new Set<() => void>();
  private readonly stateFile: string;
  private readonly options: ManagedServerOptions;
  private readonly deps: SupervisorDependencies;
  private listener: net.Server | null = null;
  private shuttingDown = false;

  constructor(deps: SupervisorDependencies) {
    this.deps = deps;
    this.options = { ...DEFAULT_SERVER_OPTIONS, ...deps.options };
    this.stateFile = path.join(deps.config.dataDir, 'run', 'servers.json');
    mkdirSync(path.dirname(this.stateFile), { recursive: true, mode: 0o700 });
    for (const [id, saved] of Object.entries(this.readState())) {
      this.create(id, saved.spec).desired = saved.desired;
    }
  }

  async listen(): Promise<void> {
    const { socketPath } = this.deps.config;
    if (await isListening(socketPath)) throw new Error('Another copy of the application already uses this data folder.');
    if (process.platform !== 'win32') rmSync(socketPath, { force: true });
    const listener = net.createServer((socket) => this.accept(socket));
    this.listener = listener;
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(socketPath, () => {
        listener.off('error', reject);
        resolve();
      });
    });
    if (process.platform !== 'win32') chmodSync(socketPath, 0o600);
  }

  /** Starts servers that were running before, one at a time so they do not fight over the CPU. */
  async startPrevious(): Promise<void> {
    const waiting = [...this.servers.values()].filter((server) => server.desired === 'running' && !server.alive);
    for (const server of waiting) server.setQueued(true);
    for (const server of waiting) {
      if (this.shuttingDown) return;
      if (!server.status().queued) continue;
      const needed = requiredMemoryMb(server.spec.memoryMb);
      const { availableMb } = readHostMemory();
      if (needed > availableMb) {
        server.setQueued(false, `Not started after the restart: it needs ${needed} MB of memory and only ${availableMb} MB is free.`);
        this.deps.log(`Skipped ${server.id}: it needs ${needed} MB and ${availableMb} MB is free.`);
        continue;
      }
      this.deps.log(`Starting ${server.id}.`);
      server.start(server.spec);
      await this.waitUntil(() => {
        const { state } = server.status();
        return this.shuttingDown || state === 'running' || state === 'stopped' || state === 'crashed';
      }, BOOT_START_LIMIT_MS);
    }
  }

  /** Saves and stops every server. Whatever has not stopped after the limit is killed. */
  async shutdown(limitMs = SHUTDOWN_LIMIT_MS): Promise<void> {
    this.shuttingDown = true;
    for (const server of this.servers.values()) server.shutdown();
    const stopped = await this.waitUntil(() => [...this.servers.values()].every((server) => !server.alive), limitMs);
    if (!stopped) {
      for (const server of this.servers.values()) {
        if (!server.alive) continue;
        this.deps.log(`${server.id} did not stop in time and was killed.`);
        server.forceKill();
      }
      await this.waitUntil(() => [...this.servers.values()].every((server) => !server.alive), 5000);
    }
  }

  async close(): Promise<void> {
    for (const socket of this.connections) socket.destroy();
    await new Promise<void>((resolve) => (this.listener ? this.listener.close(() => resolve()) : resolve()));
  }

  private info(): SupervisorInfo {
    return {
      protocol: PROTOCOL_VERSION,
      pid: process.pid,
      release: this.deps.release,
      servers: [...this.servers.values()].map((server) => server.status()),
    };
  }

  private create(id: string, spec: LaunchSpec): ManagedServer {
    const server = new ManagedServer(
      id,
      spec,
      {
        onState: (status) => {
          this.broadcast({ event: 'state', status });
          for (const wake of [...this.stateWaiters]) wake();
        },
        onConsole: (serverId, lines) => this.broadcast({ event: 'console', id: serverId, lines }),
        onDesired: () => this.saveState(),
      },
      this.options,
    );
    this.servers.set(id, server);
    return server;
  }

  private find(id: string): ManagedServer {
    const server = this.servers.get(id);
    if (!server) throw new RequestError('unknown-server', 'The server has not been started yet.');
    return server;
  }

  private readonly handlers: { [M in MethodName]: (params: Methods[M]['params'], socket: net.Socket) => Methods[M]['result'] } = {
    start: ({ id, spec }) => {
      if (this.shuttingDown) throw new RequestError('shutting-down', 'The application is shutting down.');
      (this.servers.get(id) ?? this.create(id, spec)).start(spec);
      return null;
    },
    stop: ({ id, thenStart, forget }) => {
      const server = this.servers.get(id);
      if (!server) {
        if (thenStart) this.handlers.start({ id, spec: thenStart }, null as never);
        return null;
      }
      server.stop(thenStart ?? null);
      if (forget) {
        if (server.alive) throw new RequestError('still-running', 'Stop the server first.');
        this.servers.delete(id);
        this.saveState();
      }
      return null;
    },
    kill: ({ id }) => {
      this.find(id).kill();
      return null;
    },
    write: ({ id, line }) => {
      if (/[\r\n]/.test(line)) throw new RequestError('invalid-line', 'Send one line at a time.');
      const server = this.find(id);
      if (!server.alive) throw new RequestError('not-running', 'The server is not running.');
      server.write(line);
      return null;
    },
    status: ({ id }) => {
      const info = this.info();
      return id === undefined ? info : { ...info, lines: this.servers.get(id)?.consoleLines() ?? [] };
    },
    subscribe: (_params, socket) => {
      this.subscribers.add(socket);
      return this.info();
    },
    restartWeb: () => {
      // Answer first, the caller is the process that is about to be replaced.
      setTimeout(() => this.deps.restartWeb(), 50);
      return null;
    },
  };

  private accept(socket: net.Socket): void {
    this.connections.add(socket);
    socket.setEncoding('utf8');
    const read = createLineReader(
      (message) => this.handleMessage(socket, message as RequestMessage),
      () => socket.destroy(),
    );
    socket.on('data', (chunk) => read(chunk as unknown as string));
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      this.connections.delete(socket);
      this.subscribers.delete(socket);
    });
  }

  private handleMessage(socket: net.Socket, message: RequestMessage): void {
    const reply = (response: ResponseMessage) => socket.write(`${JSON.stringify(response)}\n`);
    const { id, method } = message;
    // Reading the status always works, so a newer web process can explain what is wrong.
    if (message.v !== PROTOCOL_VERSION && method !== 'status') {
      reply({ id, ok: false, error: { code: 'protocol', message: 'Restart the container to finish the update.' } });
      return;
    }
    try {
      const handler = this.handlers[method] as ((params: unknown, socket: net.Socket) => unknown) | undefined;
      if (!handler) throw new RequestError('unknown-method', `Unknown method ${String(method)}.`);
      reply({ id, ok: true, result: handler(message.params, socket) });
    } catch (error) {
      const code = error instanceof RequestError ? error.code : 'internal';
      reply({ id, ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } });
    }
  }

  private broadcast(event: EventMessage): void {
    if (this.subscribers.size === 0) return;
    const line = `${JSON.stringify(event)}\n`;
    for (const socket of this.subscribers) socket.write(line);
  }

  private waitUntil(done: () => boolean, limitMs: number): Promise<boolean> {
    if (done()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const finish = (result: boolean) => {
        clearTimeout(timer);
        this.stateWaiters.delete(check);
        resolve(result);
      };
      const check = () => {
        if (done()) finish(true);
      };
      const timer = setTimeout(() => finish(done()), limitMs);
      this.stateWaiters.add(check);
    });
  }

  private readState(): Record<string, SavedServer> {
    try {
      return JSON.parse(readFileSync(this.stateFile, 'utf8')) as Record<string, SavedServer>;
    } catch {
      return {};
    }
  }

  private saveState(): void {
    const state: Record<string, SavedServer> = {};
    for (const server of this.servers.values()) state[server.id] = { spec: server.spec, desired: server.desired };
    writeFileSync(`${this.stateFile}.tmp`, JSON.stringify(state, null, 2));
    renameSync(`${this.stateFile}.tmp`, this.stateFile);
  }
}
