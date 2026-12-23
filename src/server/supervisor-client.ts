import { EventEmitter } from 'node:events';
import net from 'node:net';
import {
  PROTOCOL_VERSION,
  createLineReader,
  type ConsoleLine,
  type EventMessage,
  type MethodName,
  type Methods,
  type ResponseMessage,
  type ServerProcessStatus,
  type SupervisorInfo,
} from '../supervisor/protocol.ts';

const CALL_TIMEOUT_MS = 10_000;

export class SupervisorError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

interface Events {
  state: [ServerProcessStatus];
  console: [string, ConsoleLine[]];
  connected: [SupervisorInfo];
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** The web process's view of the supervisor. Reconnects on its own. */
export class SupervisorClient extends EventEmitter<Events> {
  readonly statuses = new Map<string, ServerProcessStatus>();
  info: Omit<SupervisorInfo, 'servers'> | null = null;

  private readonly socketPath: string;
  private socket: net.Socket | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private reconnectTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(socketPath: string) {
    super();
    this.socketPath = socketPath;
  }

  async connect(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const socket = net.connect(this.socketPath);
      socket.setEncoding('utf8');
      socket.once('connect', () => {
        socket.off('error', reject);
        this.attach(socket);
        resolve();
      });
      socket.once('error', reject);
    });
    const info = await this.call('subscribe', {});
    this.info = { protocol: info.protocol, pid: info.pid, release: info.release };
    this.statuses.clear();
    for (const status of info.servers) this.statuses.set(status.id, status);
    this.emit('connected', info);
  }

  /** Keeps trying until the supervisor answers. */
  async connectWithRetry(): Promise<void> {
    for (let delay = 100; !this.closed; delay = Math.min(delay * 2, 3000)) {
      try {
        await this.connect();
        return;
      } catch (error) {
        if (error instanceof SupervisorError && error.code === 'protocol') throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  call<M extends MethodName>(method: M, params: Methods[M]['params']): Promise<Methods[M]['result']> {
    const socket = this.socket;
    if (!socket) {
      return Promise.reject(new SupervisorError('offline', 'The server supervisor is not responding. Try again in a moment.'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new SupervisorError('timeout', 'The server supervisor did not answer in time. Try again.'));
      }, CALL_TIMEOUT_MS);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      socket.write(`${JSON.stringify({ v: PROTOCOL_VERSION, id, method, params })}\n`);
    });
  }

  status(id: string): ServerProcessStatus | undefined {
    return this.statuses.get(id);
  }

  async consoleLines(id: string): Promise<ConsoleLine[]> {
    return (await this.call('status', { id })).lines ?? [];
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.socket?.destroy();
  }

  private attach(socket: net.Socket): void {
    this.socket = socket;
    const read = createLineReader(
      (message) => this.handle(message as ResponseMessage | EventMessage),
      () => socket.destroy(),
    );
    socket.on('data', (chunk) => read(chunk as unknown as string));
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      this.socket = null;
      for (const call of this.pending.values()) {
        clearTimeout(call.timer);
        call.reject(new SupervisorError('offline', 'The connection to the server supervisor was lost. Try again.'));
      }
      this.pending.clear();
      if (this.closed) return;
      this.reconnectTimer = setTimeout(() => void this.connectWithRetry().catch(() => undefined), 500);
    });
  }

  private handle(message: ResponseMessage | EventMessage): void {
    if ('event' in message) {
      if (message.event === 'state') {
        this.statuses.set(message.status.id, message.status);
        this.emit('state', message.status);
      } else {
        this.emit('console', message.id, message.lines);
      }
      return;
    }
    const call = this.pending.get(message.id);
    if (!call) return;
    this.pending.delete(message.id);
    clearTimeout(call.timer);
    if (message.ok) call.resolve(message.result);
    else call.reject(new SupervisorError(message.error.code, message.error.message));
  }
}
