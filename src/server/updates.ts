import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Job, UpdateStatus } from '../shared/api.ts';
import type { AppConfig } from '../supervisor/config.ts';
import { readCurrentRelease, releaseDir, releasesDir, writeCurrentRelease } from '../supervisor/releases.ts';
import { buildRelease } from './build-release.ts';
import type { Db, KeyValue } from './db.ts';
import { ApiError, conflict, errorMessage } from './errors.ts';
import type { JobHandle, Jobs } from './jobs.ts';
import type { SupervisorClient } from './supervisor-client.ts';
import { tryRelease } from './trial.ts';

const KV_KEY = 'appUpdate';
const JOB_KIND = 'app-update';
const GIT_LIMIT_MS = 60_000;
const TRIAL_LIMIT_MS = 60_000;
const CHECK_AGAIN_MS = 60 * 60_000;
const SHOWN_CHANGES = 100;
const KEPT_RELEASES = 3;

type Found = Pick<UpdateStatus, 'available' | 'changes' | 'checkedAt' | 'error'>;
const NOTHING: Found = { available: null, changes: [], checkedAt: null, error: null };

export interface UpdaterDeps {
  config: AppConfig;
  /** The version this process runs from, or null when it was started by hand. */
  running: string | null;
  db: Db;
  dbFile: string;
  kv: KeyValue;
  jobs: Jobs;
  supervisor: SupervisorClient;
  log: (message: string) => void;
}

export interface AppUpdates {
  status(): UpdateStatus;
  freshStatus(): Promise<UpdateStatus>;
  check(): Promise<UpdateStatus>;
  start(onReady: (sha: string) => void): Job;
}

/** Updates this application from its own git repository. */
export class Updater implements AppUpdates {
  private readonly deps: UpdaterDeps;
  private checking: Promise<UpdateStatus> | null = null;

  constructor(deps: UpdaterDeps) {
    this.deps = deps;
  }

  private get supported(): boolean {
    return this.deps.running !== null && existsSync(path.join(this.deps.config.appDir, '.git'));
  }

  status(): UpdateStatus {
    const { config, running, kv, jobs } = this.deps;
    const found = this.supported ? (kv.get<Found>(KV_KEY) ?? NOTHING) : NOTHING;
    const installed = readCurrentRelease(config.dataDir)?.sha ?? running;
    const active = jobs.active(null);
    const isNews = found.available !== null && found.available !== installed;
    return {
      ...found,
      supported: this.supported,
      image: false,
      current: running,
      available: isNews ? found.available : null,
      changes: isNews ? found.changes : [],
      supervisorOutdated: this.supported && this.supervisorOutdated(installed),
      job: active?.kind === JOB_KIND ? active : null,
    };
  }

  /** The status for someone looking at the page. Asks GitHub when the last answer is old. */
  async freshStatus(): Promise<UpdateStatus> {
    const status = this.status();
    if (!status.supported || (status.checkedAt !== null && Date.now() - status.checkedAt < CHECK_AGAIN_MS)) return status;
    return this.check();
  }

  /** Looks for a newer version. A failed check keeps what was known before. */
  check(): Promise<UpdateStatus> {
    this.checking ??= this.lookForUpdate().finally(() => (this.checking = null));
    return this.checking;
  }

  private async lookForUpdate(): Promise<UpdateStatus> {
    this.assertSupported();
    const { config, running, kv, log } = this.deps;
    const before = kv.get<Found>(KV_KEY) ?? NOTHING;
    try {
      const remote = `refs/remotes/origin/${config.branch}`;
      await this.git('fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${config.branch}:${remote}`);
      const newest = (await this.git('rev-parse', '--verify', `${remote}^{commit}`)).trim();
      const changes = await this.changes(running!, newest);
      kv.set(KV_KEY, { available: changes.length > 0 ? newest : null, changes, checkedAt: Date.now(), error: null } satisfies Found);
    } catch (error) {
      log(`Checking for a new version failed: ${errorMessage(error)}`);
      kv.set(KV_KEY, { ...before, checkedAt: Date.now(), error: explain(errorMessage(error)) } satisfies Found);
    }
    return this.status();
  }

  private async changes(from: string, to: string): Promise<UpdateStatus['changes']> {
    const isKnown = await this.git('cat-file', '-e', `${from}^{commit}`).then(
      () => true,
      () => false,
    );
    const range = isKnown ? [`${from}..${to}`, '-n', String(SHOWN_CHANGES)] : [to, '-n', '20'];
    const output = await this.git('log', '--format=%H%x1f%ct%x1f%s', ...range, '--');
    return output
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => {
        const [sha, seconds, summary] = line.split('\x1f');
        return { sha: sha!, summary: summary ?? '', at: Number(seconds) * 1000 };
      });
  }

  /** Builds, tries and switches to the new version. `onReady` runs right before the switch. */
  start(onReady: (sha: string) => void): Job {
    this.assertSupported();
    const { available } = this.status();
    if (!available) throw conflict('There is no newer version to update to.');
    const { jobs, supervisor, log } = this.deps;
    const active = jobs.anyActive();
    if (active) throw conflict(`Something is still running: ${active.title}. Wait until it finishes, then update.`, 'busy');
    let restart = false;
    const job = jobs.start({ serverId: null, kind: JOB_KIND, title: 'Updating the application' }, async (handle) => {
      restart = await this.install(handle, available, onReady);
      return restart ? undefined : 'The new version is ready. Restart the container to finish the update.';
    });
    void jobs.finished(job.id).then(
      async () => {
        if (!restart) return;
        await supervisor.call('restartWeb', {}).catch((error: unknown) => log(`The web process could not be restarted: ${errorMessage(error)}`));
        // Only matters when the restart did not happen.
        setTimeout(() => jobs.close(null), 30_000).unref();
      },
      () => undefined,
    );
    return job;
  }

  private async install(job: JobHandle, sha: string, onReady: (sha: string) => void): Promise<boolean> {
    const { config, db, dbFile, jobs, log } = this.deps;
    const short = sha.slice(0, 7);
    let dir: string;
    try {
      dir = await buildRelease({ appDir: config.appDir, dataDir: config.dataDir, sha, onStep: (message) => job.update(message) });
    } catch (error) {
      log(`Building version ${short} failed: ${errorMessage(error)}`);
      throw new ApiError(500, 'update-failed', `Version ${short} could not be built, so nothing changed. The container log says why.`);
    }
    job.update('Trying it out');
    let result: 'works' | 'needs-restart';
    try {
      result = await tryRelease({ dir, config, db, dbFile, timeoutMs: TRIAL_LIMIT_MS });
    } catch (error) {
      log(`Trying version ${short} failed: ${errorMessage(error)}`);
      // Built again next time, in case the build itself was the problem.
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      throw new ApiError(500, 'update-failed', `Version ${short} did not start properly, so nothing changed. The container log says why.`);
    }
    await this.waitForOthers(job);
    try {
      // The start script of the container belongs to the same version.
      await this.git('reset', '--hard', '--quiet', sha);
      const previous = readCurrentRelease(config.dataDir)?.sha ?? this.deps.running;
      onReady(sha);
      writeCurrentRelease(config.dataDir, { sha, previous });
    } catch (error) {
      jobs.close(null);
      throw error;
    }
    if (result === 'needs-restart') jobs.close(null);
    this.removeOldReleases();
    return result === 'works';
  }

  /** A backup that is just running gets to finish. After that nothing new starts. */
  private async waitForOthers(job: JobHandle): Promise<void> {
    const { jobs } = this.deps;
    for (;;) {
      const other = jobs.anyActive(job.id);
      if (!other) break;
      job.update(`Waiting until this finishes: ${other.title}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    jobs.close('The application is just switching to a new version. Try again in a minute.');
  }

  /** The servers keep running under the old supervisor until the container restarts. */
  private supervisorOutdated(installed: string | null): boolean {
    const { config, supervisor } = this.deps;
    const used = supervisor.info?.release;
    if (!used || !installed || used === installed) return false;
    const files = (sha: string) => {
      const dir = path.join(releaseDir(config.dataDir, sha), 'dist', 'supervisor');
      return readdirSync(dir)
        .sort()
        .map((name) => `${name}\n${readFileSync(path.join(dir, name), 'utf8')}`)
        .join('\n');
    };
    try {
      return files(used) !== files(installed);
    } catch {
      return true;
    }
  }

  private removeOldReleases(): void {
    const { config, supervisor, running, log } = this.deps;
    const current = readCurrentRelease(config.dataDir);
    const needed = new Set([current?.sha, current?.previous, running, supervisor.info?.release]);
    const root = releasesDir(config.dataDir);
    const releases = readdirSync(root)
      .filter((name) => !name.startsWith('.'))
      .map((name) => ({ name, at: statSync(path.join(root, name)).mtimeMs }))
      .sort((a, b) => b.at - a.at);
    for (const { name } of releases.slice(KEPT_RELEASES).filter((release) => !needed.has(release.name))) {
      try {
        rmSync(path.join(root, name), { recursive: true, force: true });
      } catch (error) {
        log(`The old version ${name} could not be removed: ${errorMessage(error)}`);
      }
    }
  }

  private assertSupported(): void {
    if (!this.supported) throw conflict("This copy was started by hand, so it can't update itself.");
  }

  private git(...args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        'git',
        args,
        { cwd: this.deps.config.appDir, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout: GIT_LIMIT_MS, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
        (error, stdout, stderr) => (error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout)),
      );
    });
  }
}

function explain(problem: string): string {
  if (/permission denied|publickey|repository not found|authentication failed/i.test(problem)) {
    return 'GitHub refused the deploy key. Check that the key is still added to the repository.';
  }
  if (/host key verification/i.test(problem)) return "GitHub's identity could not be verified. Check the known_hosts file next to the deploy key.";
  return 'GitHub could not be reached. Check the internet connection and try again.';
}
