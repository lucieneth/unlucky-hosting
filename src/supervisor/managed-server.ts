import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { ConsoleLine, LaunchSpec, ProcessState, ServerProcessStatus } from './protocol.ts';
import { detectLogEvent, stripAnsi } from './log-events.ts';

const BUFFER_LINES = 2000;
const MAX_LINE_LENGTH = 8192;
const FLUSH_MS = 40;

export interface ManagedServerOptions {
  restartDelayMs: number;
  crashWindowMs: number;
  maxRestarts: number;
}

export const DEFAULT_SERVER_OPTIONS: ManagedServerOptions = {
  restartDelayMs: 5000,
  crashWindowMs: 10 * 60_000,
  maxRestarts: 3,
};

export interface ManagedServerEvents {
  onState: (status: ServerProcessStatus) => void;
  onConsole: (id: string, lines: ConsoleLine[]) => void;
  /** The server should be running, or no longer should. Saved so it survives a container restart. */
  onDesired: () => void;
}

/** Minecraft servers get a clean environment, never the application's own variables. */
export function serverEnvironment(cwd: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (process.platform === 'win32') {
    const keep = ['SystemRoot', 'SystemDrive', 'TEMP', 'TMP', 'PATH', 'Path', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'NUMBER_OF_PROCESSORS'];
    return Object.fromEntries(keep.filter((key) => env[key] !== undefined).map((key) => [key, env[key]]));
  }
  return {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: cwd,
    LANG: 'C.UTF-8',
    TZ: env.TZ ?? 'Europe/Prague',
  };
}

export class ManagedServer {
  readonly id: string;
  spec: LaunchSpec;
  desired: 'running' | 'stopped' = 'stopped';

  private state: ProcessState = 'stopped';
  private paused = false;
  private queued = false;
  private child: ChildProcess | null = null;
  private startedAt: number | null = null;
  private readyAt: number | null = null;
  private stoppingSince: number | null = null;
  private lastExit: ServerProcessStatus['lastExit'] = null;
  private note: string | null = null;

  private readonly lines: ConsoleLine[] = [];
  private nextSeq = 1;
  private unsent: ConsoleLine[] = [];
  private flushTimer: NodeJS.Timeout | null = null;

  private stopRequested = false;
  private killRequested = false;
  private startAfterStop: LaunchSpec | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private crashes: number[] = [];
  private shuttingDown = false;

  private readonly events: ManagedServerEvents;
  private readonly options: ManagedServerOptions;

  constructor(id: string, spec: LaunchSpec, events: ManagedServerEvents, options: ManagedServerOptions) {
    this.id = id;
    this.spec = spec;
    this.events = events;
    this.options = options;
  }

  get alive(): boolean {
    return this.child !== null;
  }

  status(): ServerProcessStatus {
    return {
      id: this.id,
      state: this.state,
      paused: this.paused && this.state === 'running',
      queued: this.queued,
      pid: this.child?.pid ?? null,
      startedAt: this.startedAt,
      readyAt: this.readyAt,
      stoppingSince: this.stoppingSince,
      lastExit: this.lastExit,
      note: this.note,
    };
  }

  consoleLines(): ConsoleLine[] {
    return this.lines;
  }

  setQueued(queued: boolean, note: string | null = null): void {
    this.queued = queued;
    this.note = note;
    this.publish();
  }

  /** Starts the process. Calling it again while the server is up does nothing. */
  start(spec: LaunchSpec): void {
    this.spec = spec;
    this.queued = false;
    this.crashes = [];
    this.cancelRestart();
    this.setDesired('running');
    if (this.child) {
      // Start pressed while stopping: come back up right after.
      if (this.state === 'stopping') this.startAfterStop = spec;
      return;
    }
    this.launch();
  }

  stop(thenStart: LaunchSpec | null): void {
    this.cancelRestart();
    this.queued = false;
    this.startAfterStop = thenStart;
    this.setDesired(thenStart ? 'running' : 'stopped');
    if (!this.child) {
      if (thenStart) {
        this.start(thenStart);
        return;
      }
      this.state = 'stopped';
      this.note = null;
      this.publish();
      return;
    }
    this.requestStop();
  }

  kill(): void {
    const wasWaiting = this.cancelRestart();
    if (!this.child) {
      if (wasWaiting) {
        this.setDesired('stopped');
        this.publish();
      }
      return;
    }
    // A restart that hangs still continues after a forced stop.
    if (!this.startAfterStop) this.setDesired('stopped');
    this.stopRequested = true;
    this.killRequested = true;
    this.append('app', 'Force stop requested.');
    this.child.kill('SIGKILL');
  }

  write(line: string): void {
    if (!this.child?.stdin?.writable) throw new Error('The server is not running.');
    this.append('in', line);
    this.child.stdin.write(`${line}\n`);
  }

  /** Asks the server to stop for a container shutdown. It stays marked as one that should run. */
  shutdown(): void {
    this.shuttingDown = true;
    this.cancelRestart();
    this.startAfterStop = null;
    if (this.child) this.requestStop();
  }

  forceKill(): void {
    this.child?.kill('SIGKILL');
  }

  private requestStop(): void {
    this.stopRequested = true;
    if (this.state !== 'stopping') {
      this.state = 'stopping';
      this.stoppingSince = Date.now();
    }
    if (this.child?.stdin?.writable) {
      this.append('in', 'stop');
      this.child.stdin.write('stop\n');
    }
    this.publish();
  }

  private launch(): void {
    const { command, args, cwd } = this.spec;
    this.stopRequested = false;
    this.killRequested = false;
    this.startAfterStop = null;
    this.paused = false;
    this.readyAt = null;
    this.stoppingSince = null;
    this.note = null;
    this.state = 'starting';
    this.startedAt = Date.now();
    this.append('app', 'Starting the server.');

    let finished = false;
    const child = spawn(command, args, {
      cwd,
      env: serverEnvironment(cwd),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      // Its own process group, so Ctrl+C in a terminal does not reach the servers directly.
      detached: process.platform !== 'win32',
    });
    this.child = child;

    this.readLines(child.stdout, 'out');
    this.readLines(child.stderr, 'err');
    child.stdin.on('error', () => {
      // The process closed its input. The exit handler reports what happened.
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (finished || child.pid !== undefined) return;
      finished = true;
      this.child = null;
      this.startedAt = null;
      this.state = 'crashed';
      this.note =
        error.code === 'ENOENT'
          ? 'Java or the server folder was not found. Check the Java version in Settings → Performance.'
          : `The server could not be started: ${error.message}`;
      this.append('app', this.note);
      this.publish();
    });
    const exited = (code: number | null, signal: NodeJS.Signals | null) => {
      if (finished) return;
      finished = true;
      this.handleExit(code, signal);
    };
    // "close" comes after the last output. The timer covers a leftover program holding the output open.
    child.on('close', exited);
    child.on('exit', (code, signal) => setTimeout(() => exited(code, signal), 2000).unref());
    this.publish();
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.child = null;
    this.startedAt = null;
    this.readyAt = null;
    this.stoppingSince = null;
    this.paused = false;
    this.lastExit = { code, signal, at: Date.now() };

    const restartWith = this.startAfterStop;
    this.startAfterStop = null;

    if (this.shuttingDown || this.stopRequested) {
      this.state = 'stopped';
      this.append('app', this.killRequested ? 'The server was force stopped.' : 'The server stopped.');
      if (restartWith && !this.shuttingDown) {
        this.spec = restartWith;
        this.launch();
        return;
      }
      this.publish();
      return;
    }

    const now = Date.now();
    this.crashes = [...this.crashes.filter((at) => now - at < this.options.crashWindowMs), now];
    const reason =
      signal === 'SIGKILL'
        ? 'The system killed the server, most likely because memory ran out.'
        : `The server closed unexpectedly (${signal ? `signal ${signal}` : `exit code ${code}`}).`;

    if (this.crashes.length > this.options.maxRestarts) {
      this.state = 'crashed';
      this.note = `${reason} It kept crashing, so it was not started again.`;
      this.append('app', this.note);
      this.publish();
      return;
    }

    this.state = 'starting';
    this.note = `${reason} Starting it again (${this.crashes.length} of ${this.options.maxRestarts}).`;
    this.append('app', this.note);
    const note = this.note;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.launch();
      this.note = note;
      this.publish();
    }, this.options.restartDelayMs);
    this.publish();
  }

  private cancelRestart(): boolean {
    if (!this.restartTimer) return false;
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.state = 'stopped';
    return true;
  }

  private setDesired(desired: 'running' | 'stopped'): void {
    this.desired = desired;
    this.events.onDesired();
  }

  private readLines(stream: NodeJS.ReadableStream, name: 'out' | 'err'): void {
    const decoder = new StringDecoder('utf8');
    let pending = '';
    const emit = (raw: string) => {
      const text = stripAnsi(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
      this.append(name, text.length > MAX_LINE_LENGTH ? `${text.slice(0, MAX_LINE_LENGTH)}…` : text);
      if (name === 'out') this.handleLogLine(text);
    };
    stream.on('data', (chunk: Buffer) => {
      pending += decoder.write(chunk);
      const parts = pending.split('\n');
      pending = parts.pop() ?? '';
      for (const part of parts) emit(part);
      if (pending.length > MAX_LINE_LENGTH * 4) {
        emit(pending);
        pending = '';
      }
    });
    stream.on('end', () => {
      if (pending !== '') emit(pending);
      pending = '';
    });
  }

  private handleLogLine(text: string): void {
    switch (detectLogEvent(text)) {
      case 'ready':
        if (this.state !== 'starting') return;
        this.state = 'running';
        this.readyAt = Date.now();
        this.note = null;
        break;
      case 'paused':
        this.paused = true;
        break;
      case 'resumed':
        if (!this.paused) return;
        this.paused = false;
        break;
      case 'stop-command':
        // Someone typed /stop in the game or in the console. That is not a crash.
        if (this.stopRequested) return;
        this.stopRequested = true;
        this.state = 'stopping';
        this.stoppingSince = Date.now();
        this.setDesired('stopped');
        break;
      default:
        return;
    }
    this.publish();
  }

  private append(stream: ConsoleLine['stream'], text: string): void {
    const line: ConsoleLine = { seq: this.nextSeq++, at: Date.now(), stream, text };
    this.lines.push(line);
    if (this.lines.length > BUFFER_LINES) this.lines.splice(0, this.lines.length - BUFFER_LINES);
    this.unsent.push(line);
    // Sending in small batches keeps a chatty server from flooding the socket.
    this.flushTimer ??= setTimeout(() => this.flush(), FLUSH_MS);
  }

  private flush(): void {
    this.flushTimer = null;
    if (this.unsent.length === 0) return;
    const lines = this.unsent;
    this.unsent = [];
    this.events.onConsole(this.id, lines);
  }

  private publish(): void {
    this.events.onState(this.status());
  }
}
