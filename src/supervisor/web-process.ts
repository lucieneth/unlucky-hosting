import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCurrentRelease, releaseDir, writeCurrentRelease } from './releases.ts';

const QUICK_EXIT_MS = 60_000;

/** Runs the web process and brings it back whenever it goes away. */
export class WebProcess {
  private child: ChildProcess | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;
  private quickExits = 0;
  private readonly dataDir: string;
  private readonly log: (message: string) => void;
  /** In the Docker image, versions left in the data folder by an installation from git do not count. */
  private readonly isImage: boolean;

  constructor(dataDir: string, log: (message: string) => void, isImage = false) {
    this.isImage = isImage;
    this.dataDir = dataDir;
    this.log = log;
  }

  start(): void {
    if (this.child || this.stopping) return;
    const startedAt = Date.now();
    const child = fork(this.entry(), [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    this.child = child;
    child.on('error', (error) => this.log(`The web process could not be started: ${error.message}`));
    child.on('close', (code, signal) => {
      this.child = null;
      if (this.stopping) return;
      this.quickExits = Date.now() - startedAt < QUICK_EXIT_MS ? this.quickExits + 1 : 1;
      this.log(`The web process ended (${signal ?? `code ${code}`}). Starting it again.`);
      if (this.quickExits >= 4) this.fallBack();
      this.schedule(Math.min(500 * 2 ** (this.quickExits - 1), 15_000));
    });
  }

  /** Replaces the running web process, for example after an update. */
  restart(): void {
    this.quickExits = 0;
    if (!this.child) {
      this.schedule(0);
      return;
    }
    const child = this.child;
    this.requestExit(child);
    setTimeout(() => {
      if (this.child === child) child.kill('SIGKILL');
    }, 10_000).unref();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    const child = this.child;
    if (!child) return;
    await new Promise<void>((resolve) => {
      child.once('close', () => resolve());
      this.requestExit(child);
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    });
  }

  private requestExit(child: ChildProcess): void {
    if (child.connected) child.send({ type: 'shutdown' });
    else child.kill('SIGTERM');
  }

  private schedule(delay: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.start();
    }, delay);
  }

  private entry(): string {
    const release = this.isImage ? null : readCurrentRelease(this.dataDir);
    if (release) {
      const file = path.join(releaseDir(this.dataDir, release.sha), 'dist', 'server', 'main.js');
      if (existsSync(file)) return file;
    }
    const self = fileURLToPath(import.meta.url);
    return path.join(path.dirname(self), '..', 'server', `main${path.extname(self)}`);
  }

  /** A freshly installed version that cannot stay up is swapped for the one before it. */
  private fallBack(): void {
    const release = this.isImage ? null : readCurrentRelease(this.dataDir);
    if (!release?.previous || !existsSync(releaseDir(this.dataDir, release.previous))) return;
    this.log(`Version ${release.sha.slice(0, 7)} keeps failing. Going back to ${release.previous.slice(0, 7)}.`);
    writeCurrentRelease(this.dataDir, { sha: release.previous, previous: null });
    this.quickExits = 0;
  }
}
