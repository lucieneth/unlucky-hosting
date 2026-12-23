import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ClientMessage, ConsoleLine, Job, Server, ServerMessage } from '../../shared/api.ts';
import { api, ApiFailure, jobPath } from './api.ts';

const SIGNED_OUT = 4401;
const MAX_LINES = 5000;
const RETRY_MS = [500, 1000, 2000, 4000, 8000];

interface LiveState {
  connected: boolean;
  /** Null until the first list arrives. */
  servers: Server[] | null;
  jobs: ReadonlyMap<string, Job>;
}

type ConsoleListener = (lines: ConsoleLine[]) => void;

/** One WebSocket for the whole page: states of servers, progress of jobs and the open console. */
class Live {
  private state: LiveState = { connected: false, servers: null, jobs: new Map() };
  private readonly listeners = new Set<() => void>();
  private readonly jobListeners = new Set<(job: Job) => void>();
  private socket: WebSocket | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private wanted = false;
  private console: { serverId: string; lines: ConsoleLine[]; listener: ConsoleListener } | null = null;
  signedOut: () => void = () => {};

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  readonly snapshot = () => this.state;

  private set(change: Partial<LiveState>): void {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  open(): void {
    if (this.wanted) return;
    this.wanted = true;
    this.connect();
    document.addEventListener('visibilitychange', this.wake);
    window.addEventListener('online', this.wake);
  }

  close(): void {
    this.wanted = false;
    document.removeEventListener('visibilitychange', this.wake);
    window.removeEventListener('online', this.wake);
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.socket?.close();
    this.socket = null;
    this.set({ connected: false, servers: null, jobs: new Map() });
  }

  /** A phone cuts the connection when the page is hidden, so it is renewed right after coming back. */
  private readonly wake = () => {
    if (document.visibilityState === 'visible' && this.retry) {
      clearTimeout(this.retry);
      this.retry = null;
      this.connect();
    }
  };

  private connect(): void {
    const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${api.url('/ws')}`);
    this.socket = socket;
    socket.onopen = () => {
      this.failures = 0;
      this.set({ connected: true });
      if (this.console) this.send({ type: 'watch-console', serverId: this.console.serverId });
    };
    socket.onmessage = (event) => this.received(JSON.parse(String(event.data)) as ServerMessage);
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.set({ connected: false });
      if (event.code === SIGNED_OUT) this.signedOut();
      else if (this.wanted) this.retryLater();
    };
  }

  private retryLater(): void {
    const wait = RETRY_MS[Math.min(this.failures++, RETRY_MS.length - 1)]!;
    this.retry = setTimeout(() => {
      this.retry = null;
      // A refused connection does not say why. This request does, and signs the page out when needed.
      void api.get('/me').catch(() => {});
      if (this.wanted) this.connect();
    }, wait);
  }

  private send(message: ClientMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  private received(message: ServerMessage): void {
    if (message.type === 'servers') {
      this.set({ servers: message.servers });
    } else if (message.type === 'job') {
      const jobs = new Map(this.state.jobs);
      jobs.set(message.job.id, message.job);
      this.set({ jobs });
      for (const listener of this.jobListeners) listener(message.job);
    } else if (message.type === 'console-start' || message.type === 'console') {
      const watched = this.console;
      if (!watched || watched.serverId !== message.serverId) return;
      const last = message.type === 'console-start' ? -1 : (watched.lines.at(-1)?.seq ?? -1);
      const lines = message.type === 'console-start' ? message.lines : [...watched.lines, ...message.lines.filter((line) => line.seq > last)];
      watched.lines = lines.length > MAX_LINES ? lines.slice(-MAX_LINES) : lines;
      watched.listener(watched.lines);
    }
  }

  watchConsole(serverId: string, listener: ConsoleListener): () => void {
    const watched = { serverId, lines: [], listener };
    this.console = watched;
    this.send({ type: 'watch-console', serverId });
    return () => {
      if (this.console !== watched) return;
      this.console = null;
      this.send({ type: 'unwatch-console' });
    };
  }

  onJob(listener: (job: Job) => void): () => void {
    this.jobListeners.add(listener);
    return () => void this.jobListeners.delete(listener);
  }

  /** Waits for the end of a job. Asks for it now and then, because a message can be lost with the connection. */
  finished(jobId: string): Promise<Job> {
    return new Promise((resolve, reject) => {
      const done = (job: Job) => {
        if (job.id !== jobId || job.status === 'running') return;
        stop();
        clearInterval(timer);
        resolve(job);
      };
      const ask = () =>
        api.get<Job>(jobPath({ id: jobId })).then(done, (error: unknown) => {
          if (error instanceof ApiFailure && error.status === 404) {
            stop();
            clearInterval(timer);
            reject(new Error('The result is not known, the application was restarted.'));
          }
        });
      const stop = this.onJob(done);
      const timer = setInterval(ask, 15_000);
      void ask();
    });
  }
}

export const live = new Live();

export const useLive = () => useSyncExternalStore(live.subscribe, live.snapshot);

export function useServer(serverId: string): Server | null {
  return useLive().servers?.find((server) => server.id === serverId) ?? null;
}

export function useConsole(serverId: string): ConsoleLine[] | null {
  const [lines, setLines] = useState<ConsoleLine[] | null>(null);
  useEffect(() => {
    setLines(null);
    // A busy server writes many lines, the page repaints at most once per frame.
    let frame = 0;
    let latest: ConsoleLine[] = [];
    const stop = live.watchConsole(serverId, (next) => {
      latest = next;
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        setLines(latest);
      });
    });
    return () => {
      cancelAnimationFrame(frame);
      stop();
    };
  }, [serverId]);
  return lines;
}

/** Runs something whenever a job of the server ends, for example to load the list of backups again. */
export function useJobEnd(serverId: string | null, action: (job: Job) => void): void {
  const latest = useRef(action);
  latest.current = action;
  useEffect(() => live.onJob((job) => job.status !== 'running' && job.serverId === serverId && latest.current(job)), [serverId]);
}
