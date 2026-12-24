import net from 'node:net';
import {
  bareHost,
  canWait,
  configurationDisconnect,
  keepAlive,
  LOGIN,
  loginDisconnect,
  loginFinished,
  transfer,
} from './login-protocol.ts';
import { packet, PacketSplitter, text, type Packet } from './packets.ts';

export interface Knock {
  /** Nobody has verified this name yet. */
  name: string;
  ip: string;
}

export interface KnockAnswer {
  /** Keep the player connected until the server runs. Without it they get the message and have to join again. */
  wait: boolean;
  message: string;
}

export interface DoormanOptions {
  port: number;
  host?: string | undefined;
  /** The answer for the server list, as JSON. Asking for it wakes nothing. */
  status: (protocol: number) => Promise<string>;
  knock: (knock: Knock) => Promise<KnockAnswer>;
}

const MAX_CONNECTIONS = 100;
const MAX_CONNECTIONS_PER_IP = 20;
/** Everything a client says before it waits is small. */
const MAX_PACKET = 8 * 1024;
const HURRY_MS = 5000;
const KEEP_ALIVE_MS = 10_000;

/**
 * Stands at the port of a sleeping server. It shows the server in the list, and tells the app when somebody wants to join.
 *
 * It never passes on the game itself. Players who can wait are sent to the server when it runs, and their
 * connection here ends.
 */
export class Doorman {
  private readonly options: DoormanOptions;
  private readonly listener: net.Server;
  private readonly visitors = new Set<Visitor>();

  constructor(options: DoormanOptions) {
    this.options = options;
    this.listener = net.createServer((socket) => this.greet(socket));
  }

  get port(): number {
    return this.options.port;
  }

  get waiting(): number {
    return [...this.visitors].filter((visitor) => visitor.isWaiting).length;
  }

  /** The protocol of somebody who waits, or null when nobody does. */
  get waitingProtocol(): number | null {
    return [...this.visitors].find((visitor) => visitor.isWaiting)?.protocol ?? null;
  }

  async open(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.listener.once('error', reject);
      this.listener.listen({ port: this.options.port, host: this.options.host }, () => {
        this.listener.off('error', reject);
        // An error while accepting one connection must not take the app down.
        this.listener.on('error', () => undefined);
        resolve();
      });
    });
  }

  /** Frees the port. Players who wait stay connected, everyone else is let go. */
  async leavePort(): Promise<void> {
    for (const visitor of this.visitors) if (!visitor.isWaiting) visitor.leave();
    if (!this.listener.listening) return;
    // The callback of close() would wait for the players too, so watch the listener itself.
    this.listener.close();
    await new Promise((resolve) => setImmediate(resolve));
  }

  /** The server runs on the same port now. */
  sendIn(): void {
    for (const visitor of this.visitors) visitor.sendIn();
  }

  refuse(message: string): void {
    for (const visitor of this.visitors) visitor.refuse(message);
  }

  async close(): Promise<void> {
    await this.leavePort();
    for (const visitor of this.visitors) visitor.leave();
  }

  private greet(socket: net.Socket): void {
    const ip = plainAddress(socket.remoteAddress ?? '');
    const sameIp = [...this.visitors].filter((visitor) => visitor.ip === ip).length;
    if (this.visitors.size >= MAX_CONNECTIONS || sameIp >= MAX_CONNECTIONS_PER_IP) {
      socket.destroy();
      return;
    }
    const visitor = new Visitor(socket, ip, this.options);
    this.visitors.add(visitor);
    socket.on('close', () => {
      visitor.left();
      this.visitors.delete(visitor);
    });
  }
}

type Phase = 'greeting' | 'status' | 'login' | 'deciding' | 'accepting' | 'waiting' | 'leaving';

/** One connection to the port of a sleeping server. */
class Visitor {
  readonly ip: string;
  private readonly socket: net.Socket;
  private readonly options: DoormanOptions;
  private readonly splitter = new PacketSplitter(MAX_PACKET);
  private phase: Phase = 'greeting';
  protocol = 0;
  private host = '';
  private port = 0;
  /** What to say once the client is ready to listen. */
  private farewell: Buffer | null = null;
  private hurry: NodeJS.Timeout;
  private pulse: NodeJS.Timeout | null = null;

  constructor(socket: net.Socket, ip: string, options: DoormanOptions) {
    this.socket = socket;
    this.ip = ip;
    this.options = options;
    this.hurry = setTimeout(() => this.leave(), HURRY_MS);
    socket.setNoDelay(true);
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => this.read(chunk));
  }

  get isWaiting(): boolean {
    return this.phase === 'deciding' || this.phase === 'accepting' || this.phase === 'waiting';
  }

  private get saidEnough(): boolean {
    return this.phase === 'waiting' || this.phase === 'leaving';
  }

  sendIn(): void {
    if (this.phase !== 'accepting' && this.phase !== 'waiting') return;
    this.sayFarewell(transfer(this.protocol, this.host, this.port));
  }

  refuse(message: string): void {
    if (this.phase !== 'accepting' && this.phase !== 'waiting') return;
    this.sayFarewell(configurationDisconnect(message));
  }

  leave(): void {
    this.phase = 'leaving';
    this.socket.destroy();
  }

  left(): void {
    this.phase = 'leaving';
    clearTimeout(this.hurry);
    if (this.pulse) clearInterval(this.pulse);
  }

  private read(chunk: Buffer): void {
    // Modded clients introduce themselves at length while they wait. Nothing of that is needed.
    if (this.saidEnough) return;
    try {
      for (const received of this.splitter.add(chunk)) {
        this.handle(received);
        if (this.saidEnough) return;
      }
    } catch {
      this.leave();
    }
  }

  private handle({ id, body }: Packet): void {
    if (this.phase === 'greeting' && id === 0) {
      this.protocol = body.varInt();
      this.host = bareHost(body.text(1024));
      this.port = body.uint16();
      const intent = body.varInt();
      if (intent < 1 || intent > 3) throw new Error('Unknown intent.');
      this.phase = intent === 1 ? 'status' : 'login';
    } else if (this.phase === 'status' && id === 0) {
      void this.showStatus();
    } else if (this.phase === 'status' && id === 1) {
      this.phase = 'leaving';
      this.socket.end(packet(1, body.bytes(8)));
    } else if (this.phase === 'login' && id === LOGIN.start) {
      const name = body.text(16);
      if (!/^[\x21-\x7e]{1,16}$/.test(name)) throw new Error('Invalid name.');
      const uuid = canWait(this.protocol) ? Buffer.from(body.bytes(16)) : null;
      this.phase = 'deciding';
      clearTimeout(this.hurry);
      void this.askToJoin(name, uuid);
    } else if (this.phase === 'accepting' && id === LOGIN.acknowledged) {
      clearTimeout(this.hurry);
      this.phase = 'waiting';
      if (this.farewell) return this.sayFarewell(this.farewell);
      const beat = () => this.socket.write(keepAlive(BigInt(Date.now())));
      this.pulse = setInterval(beat, KEEP_ALIVE_MS);
      beat();
    } else {
      throw new Error('Unexpected packet.');
    }
  }

  private async showStatus(): Promise<void> {
    try {
      const status = await this.options.status(this.protocol);
      if (this.phase === 'status') this.socket.write(packet(0, text(status)));
    } catch {
      this.leave();
    }
  }

  private async askToJoin(name: string, uuid: Buffer | null): Promise<void> {
    let answer: KnockAnswer;
    try {
      answer = await this.options.knock({ name, ip: this.ip });
    } catch {
      answer = { wait: false, message: 'The server could not be woken up. Try again later.' };
    }
    if (this.phase !== 'deciding') return;
    if (answer.wait && uuid && this.host) {
      this.phase = 'accepting';
      this.hurry = setTimeout(() => this.leave(), HURRY_MS);
      this.socket.write(loginFinished(this.protocol, uuid, name));
    } else {
      this.phase = 'leaving';
      this.endWith(loginDisconnect(answer.message));
    }
  }

  private sayFarewell(farewell: Buffer): void {
    if (this.phase === 'accepting') {
      this.farewell = farewell;
      return;
    }
    this.phase = 'leaving';
    if (this.pulse) clearInterval(this.pulse);
    this.endWith(farewell);
  }

  /** The client ends the connection itself when it has read the message. One that does not is cut off. */
  private endWith(last: Buffer): void {
    this.socket.write(last);
    this.hurry = setTimeout(() => this.socket.destroy(), HURRY_MS);
  }
}

/** IPv4 clients of a dual-stack port look like ::ffff:192.168.1.5. */
function plainAddress(address: string): string {
  return address.startsWith('::ffff:') ? address.slice(7) : address;
}
