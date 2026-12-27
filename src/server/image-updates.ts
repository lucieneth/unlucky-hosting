import { z } from 'zod';
import type { Job, UpdateStatus } from '../shared/api.ts';
import type { KeyValue } from './db.ts';
import { fetchJson } from './download.ts';
import { ApiError, conflict, errorMessage } from './errors.ts';
import type { AppUpdates } from './updates.ts';
import { APP_VERSION } from './version.ts';

const RELEASES_URL = 'https://api.github.com/repos/lucieneth/unlucky-hosting/releases?per_page=30';
const KV_KEY = 'imageUpdate';
const CHECK_AGAIN_MS = 60 * 60_000;

const Releases = z.array(
  z.object({ tag_name: z.string(), name: z.string().nullable(), published_at: z.string().nullable(), draft: z.boolean(), prerelease: z.boolean() }),
);
interface Found {
  releases: { sha: string; summary: string; at: number }[];
  checkedAt: number | null;
  error: string | null;
}
const NOTHING: Found = { releases: [], checkedAt: null, error: null };

/** Whether version `a` is newer than `b`. A finished version is newer than its own previews. */
export function isNewer(a: string, b: string): boolean {
  const parse = (version: string) => /^v?(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(version);
  const [left, right] = [parse(a), parse(b)];
  if (!left || !right) return false;
  for (const part of [1, 2, 3]) {
    const difference = Number(left[part]) - Number(right[part]);
    if (difference !== 0) return difference > 0;
  }
  return left[4] === undefined && right[4] !== undefined;
}

/** In the Docker image a new version comes with a new image. This only says that there is one. */
export class ImageUpdates implements AppUpdates {
  private readonly kv: KeyValue;
  private readonly log: (message: string) => void;
  private checking: Promise<UpdateStatus> | null = null;

  constructor(kv: KeyValue, log: (message: string) => void) {
    this.kv = kv;
    this.log = log;
  }

  status(): UpdateStatus {
    const { releases, checkedAt, error } = this.kv.get<Found>(KV_KEY) ?? NOTHING;
    const changes = releases.filter((release) => isNewer(release.sha, APP_VERSION)).sort((a, b) => (isNewer(a.sha, b.sha) ? -1 : 1));
    return {
      supported: false,
      image: true,
      current: APP_VERSION,
      available: changes[0]?.sha ?? null,
      changes,
      checkedAt,
      error,
      supervisorOutdated: false,
      job: null,
    };
  }

  async freshStatus(): Promise<UpdateStatus> {
    const status = this.status();
    return status.checkedAt !== null && Date.now() - status.checkedAt < CHECK_AGAIN_MS ? status : this.check();
  }

  check(): Promise<UpdateStatus> {
    this.checking ??= this.look().finally(() => (this.checking = null));
    return this.checking;
  }

  private async look(): Promise<UpdateStatus> {
    try {
      const releases = (await fetchJson(RELEASES_URL, Releases))
        .filter((release) => !release.draft && !release.prerelease)
        .map((release) => ({
          sha: release.tag_name.replace(/^v/, ''),
          summary: release.name || release.tag_name,
          at: Date.parse(release.published_at ?? '') || 0,
        }));
      this.kv.set(KV_KEY, { releases, checkedAt: Date.now(), error: null } satisfies Found);
    } catch (error) {
      this.log(`Checking for a new version failed: ${errorMessage(error)}`);
      const message = error instanceof ApiError ? error.message : 'GitHub could not be reached. Check the internet connection and try again.';
      this.kv.set(KV_KEY, { ...(this.kv.get<Found>(KV_KEY) ?? NOTHING), checkedAt: Date.now(), error: message } satisfies Found);
    }
    return this.status();
  }

  start(): Job {
    throw conflict('Update by downloading the new Docker image. The README says how.');
  }
}
