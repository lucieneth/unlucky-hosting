import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Job } from '../shared/api.ts';
import type { Db } from './db.ts';
import { ApiError, conflict, errorMessage } from './errors.ts';

export interface JobHandle {
  readonly id: string;
  update(message: string, progress?: number | null): void;
  /** Saved to disk, so an interrupted job can be cleaned up after a restart. */
  remember(data: Record<string, unknown>): void;
}

export interface JobOptions {
  serverId: string | null;
  serverName?: string;
  kind: string;
  /** Shown next to the Working state, for example "Backing up". */
  title: string;
}

export interface InterruptedJob {
  id: string;
  serverId: string | null;
  kind: string;
  title: string;
  data: Record<string, unknown>;
}

interface JobRow {
  id: string;
  server_id: string | null;
  kind: string;
  title: string;
  status: Job['status'];
  message: string | null;
  error: string | null;
  data: string;
  started_at: number;
  finished_at: number | null;
}

const KEEP_FINISHED_MS = 30 * 24 * 60 * 60_000;

export class Jobs extends EventEmitter<{ job: [Job] }> {
  private readonly db: Db;
  private readonly running = new Map<string, { job: Job; done: Promise<void> }>();
  private closedReason: string | null = null;
  private readonly log: (message: string) => void;

  constructor(db: Db, log: (message: string) => void) {
    super();
    this.db = db;
    this.log = log;
  }

  /** Starts a job right away. A server has at most one at a time. */
  start(options: JobOptions, work: (job: JobHandle) => Promise<string | void>): Job {
    if (this.closedReason) throw conflict(this.closedReason, 'busy');
    this.assertIdle(options.serverId, options.serverName);
    const job: Job = {
      id: randomUUID(),
      serverId: options.serverId,
      kind: options.kind,
      title: options.title,
      status: 'running',
      message: null,
      progress: null,
      error: null,
      startedAt: Date.now(),
      finishedAt: null,
    };
    this.db.prepare('DELETE FROM jobs WHERE finished_at < ?').run(Date.now() - KEEP_FINISHED_MS);
    this.db
      .prepare("INSERT INTO jobs (id, server_id, kind, title, status, started_at) VALUES (?, ?, ?, ?, 'running', ?)")
      .run(job.id, job.serverId, job.kind, job.title, job.startedAt);

    const handle: JobHandle = {
      id: job.id,
      update: (message, progress = null) => {
        job.message = message;
        job.progress = progress;
        this.emit('job', { ...job });
      },
      remember: (data) => {
        this.db.prepare('UPDATE jobs SET data = ? WHERE id = ?').run(JSON.stringify(data), job.id);
      },
    };
    const done = (async () => {
      // Lets the caller answer the request before the first progress message.
      await new Promise((resolve) => setImmediate(resolve));
      try {
        job.message = (await work(handle)) ?? null;
        job.status = 'done';
        job.progress = 1;
      } catch (error) {
        job.status = 'failed';
        job.error = errorMessage(error);
        if (!(error instanceof ApiError)) this.log(`Job "${job.title}" failed: ${error instanceof Error ? error.stack : String(error)}`);
      }
      job.finishedAt = Date.now();
      this.db
        .prepare('UPDATE jobs SET status = ?, message = ?, error = ?, finished_at = ? WHERE id = ?')
        .run(job.status, job.message, job.error, job.finishedAt, job.id);
      this.running.delete(job.id);
      this.emit('job', { ...job });
    })();
    this.running.set(job.id, { job, done });
    this.emit('job', { ...job });
    return { ...job };
  }

  active(serverId: string | null): Job | null {
    for (const { job } of this.running.values()) if (job.serverId === serverId) return { ...job };
    return null;
  }

  /** Any running job, leaving out the one that asks. */
  anyActive(exceptId?: string): Job | null {
    for (const { job } of this.running.values()) if (job.id !== exceptId) return { ...job };
    return null;
  }

  assertIdle(serverId: string | null, serverName?: string): void {
    const active = this.active(serverId);
    if (!active) return;
    throw conflict(`${serverName ?? 'The application'} is busy: ${active.title}. Wait until it finishes.`, 'busy');
  }

  /** Waits for a job to end and throws its error. */
  async finished(jobId: string): Promise<Job> {
    await this.running.get(jobId)?.done;
    const job = this.get(jobId);
    if (!job) throw new Error('Unknown job.');
    if (job.status === 'failed') throw new ApiError(500, 'job-failed', job.error ?? `${job.title} failed.`);
    return job;
  }

  async whenIdle(serverId: string): Promise<void> {
    for (;;) {
      const entry = [...this.running.values()].find(({ job }) => job.serverId === serverId);
      if (!entry) return;
      await entry.done;
    }
  }

  /** Stops new jobs from starting, for example right before the web process is replaced. */
  close(reason: string | null): void {
    this.closedReason = reason;
  }

  get(id: string): Job | null {
    const running = this.running.get(id);
    if (running) return { ...running.job };
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | undefined;
    if (!row) return null;
    return {
      id: row.id,
      serverId: row.server_id,
      kind: row.kind,
      title: row.title,
      status: row.status,
      message: row.message,
      progress: row.status === 'done' ? 1 : null,
      error: row.error,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
    };
  }

  /** Jobs that were running when the web process went away. They are marked as failed. */
  takeInterrupted(): InterruptedJob[] {
    const rows = this.db.prepare("SELECT * FROM jobs WHERE status = 'running'").all() as JobRow[];
    this.db
      .prepare("UPDATE jobs SET status = 'failed', error = 'The application restarted before this finished. Try again.', finished_at = ? WHERE status = 'running'")
      .run(Date.now());
    return rows.map((row) => ({
      id: row.id,
      serverId: row.server_id,
      kind: row.kind,
      title: row.title,
      data: JSON.parse(row.data) as Record<string, unknown>,
    }));
  }
}
