import type { z } from 'zod';
import type { CatalogSource, Software } from '../shared/api.ts';
import { fetchJson, fetchText, type Checksum } from './download.ts';
import { ApiError } from './errors.ts';

const TIMEOUT_MS = 10_000;
const KEEP_MS = 5 * 60_000;
const KEEP_AT_MOST = 200;
/** After a failure the source is left alone for a while, so pages do not wait for it again and again. */
const PAUSE_MS = 30_000;

/** What a file has to fit. */
export interface Target {
  software: Software;
  mcVersion: string;
}

export interface CatalogFile {
  name: string;
  url: string;
  checksum: Checksum;
}

export interface CatalogVersion {
  source: CatalogSource;
  projectId: string;
  id: string;
  number: string;
  /** release, beta, alpha, or a name that the author made up. */
  channel: string;
  publishedAt: number;
  /** Where the mod belongs, in the words of the source. */
  side: string | null;
  /** Null when the author offers it only on another site. */
  file: CatalogFile | null;
  /** Other mods or plugins it does not work without. */
  needs: { projectId: string | null; versionId: string | null; name: string | null }[];
}

export interface CatalogProject {
  id: string;
  title: string;
  iconUrl: string | null;
  pageUrl: string;
  side: string | null;
}

export interface CatalogHit extends CatalogProject {
  author: string;
  description: string;
  downloads: number;
}

export interface Hashes {
  sha512: string;
  sha256: string;
}

export interface Installed extends Hashes {
  projectId: string;
  channel: string | null;
}

/** One place that offers mods or plugins. Maps are keyed by the sha512 of the file that was asked about. */
export interface Catalog {
  readonly title: string;
  search(target: Target, query: string, offset: number, limit: number): Promise<{ total: number; hits: CatalogHit[] }>;
  identify(files: Hashes[]): Promise<Map<string, CatalogVersion>>;
  projects(ids: string[]): Promise<Map<string, CatalogProject>>;
  /** The newest version for the target, as stable as the installed one or more. */
  newest(target: Target, files: Installed[]): Promise<Map<string, CatalogVersion>>;
  /** The best version of one project for the target. */
  version(target: Target, projectId: string, versionId: string | null): Promise<CatalogVersion | null>;
}

/** Talks to one source: remembers answers for a few minutes and says it plainly when the source is down. */
export class CatalogClient {
  private readonly title: string;
  private readonly base: string;
  private readonly answers = new Map<string, { until: number; answer: Promise<unknown> }>();
  private pausedUntil = 0;

  constructor(title: string, base: string) {
    this.title = title;
    this.base = base;
  }

  /** Null when the source does not know it. */
  get<T extends z.ZodType>(path: string, schema: T): Promise<z.output<T> | null> {
    return this.remember(path, () => this.ask((url) => fetchJson(url, schema, { timeoutMs: TIMEOUT_MS }), path));
  }

  text(path: string): Promise<string | null> {
    return this.remember(path, () => this.ask((url) => fetchText(url, TIMEOUT_MS), path));
  }

  post<T extends z.ZodType>(path: string, body: unknown, schema: T): Promise<z.output<T> | null> {
    return this.ask((url) => fetchJson(url, schema, { timeoutMs: TIMEOUT_MS, body }), path);
  }

  private remember<T>(path: string, ask: () => Promise<T | null>): Promise<T | null> {
    const now = Date.now();
    const known = this.answers.get(path);
    if (known && known.until > now) return known.answer as Promise<T | null>;
    const answer = ask();
    this.answers.delete(path);
    this.answers.set(path, { until: now + KEEP_MS, answer });
    if (this.answers.size > KEEP_AT_MOST) this.answers.delete(this.answers.keys().next().value!);
    answer.catch(() => {
      if (this.answers.get(path)?.answer === answer) this.answers.delete(path);
    });
    return answer;
  }

  private async ask<T>(fetchFrom: (url: string) => Promise<T>, path: string): Promise<T | null> {
    if (Date.now() < this.pausedUntil) throw this.down();
    try {
      return await fetchFrom(this.base + path);
    } catch (error) {
      const status = error instanceof ApiError ? error.details?.['status'] : undefined;
      if (status === 404) return null;
      if (typeof status === 'number' && status < 500 && status !== 429) throw error;
      this.pausedUntil = Date.now() + PAUSE_MS;
      throw this.down();
    }
  }

  private down(): ApiError {
    return new ApiError(502, 'source-down', `${this.title} is not answering right now. Installed files keep working. Try again in a minute.`);
  }
}

/** Runs the work for every item, a few at a time. */
export async function inParallel<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(limit, queue.length) }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
    }),
  );
}

export const secureUrl = (url: string | null | undefined) => (url?.startsWith('https://') ? url : null);
