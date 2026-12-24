import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { CatalogSource, Job, Mod, ModList, ModPlan, ModSearch, Software } from '../shared/api.ts';
import type { Catalog, CatalogProject, CatalogVersion, Target } from './catalog.ts';
import type { Db } from './db.ts';
import { downloadFile } from './download.ts';
import { badRequest, conflict, errorMessage, notFound } from './errors.ts';
import { uploadFile } from './files.ts';
import { exists, isMissing, readJsonIfExists, resolveInside, writeFileAtomic } from './fs-utils.ts';
import { manifestValue, readJar } from './jar.ts';
import type { InterruptedJob, JobHandle, Jobs } from './jobs.ts';
import type { Servers } from './servers.ts';
import type { ServerRecord, ServerStore } from './store.ts';

const JAR = '.jar';
const DISABLED = '.disabled';
const JOB_KIND = 'mods';
const STAGING_PREFIX = '.mods-';
const UNDO_FILE = 'undo.json';
const MAX_JAR_BYTES = 1024 * 1024 * 1024;
const MAX_NEEDS = 50;
const SEARCH_PAGE = 20;
/** Opening the list looks for updates by itself when the last look is older than this. */
const CHECK_AGAIN_MS = 12 * 60 * 60_000;
const FILE_NAME = /^[^./\\<>:"|?*\p{Cc}][^/\\<>:"|?*\p{Cc}]{0,199}$/u;
const DESCRIPTIONS = ['fabric.mod.json', 'META-INF/neoforge.mods.toml', 'META-INF/mods.toml', 'paper-plugin.yml', 'plugin.yml', 'META-INF/MANIFEST.MF'];

interface Row {
  server_id: string;
  file: string;
  size: number;
  modified_at: number;
  sha512: string;
  sha256: string;
  name: string;
  version: string | null;
  side: string | null;
  source: Mod['source'];
  project_id: string | null;
  version_id: string | null;
  channel: string | null;
  published_at: number | null;
  icon_url: string | null;
  page_url: string | null;
  /** 1 after the catalogues were asked about this file. */
  identified: number;
  /** The newer version as JSON, so an update does not have to look for it again. */
  latest: string | null;
}

const COLUMNS = [
  'server_id', 'file', 'size', 'modified_at', 'sha512', 'sha256', 'name', 'version', 'side', 'source',
  'project_id', 'version_id', 'channel', 'published_at', 'icon_url', 'page_url', 'identified', 'latest',
] as const satisfies (keyof Row)[];

/** One file that comes, and the one it replaces. */
interface Change {
  old: Row | null;
  version: CatalogVersion;
  title: string;
  project: CatalogProject | null;
}

interface Undo {
  at: number;
  items: { old: Row; file: string }[];
}

export interface ModsOptions {
  db: Db;
  store: ServerStore;
  servers: Servers;
  jobs: Jobs;
  catalogs: Record<CatalogSource, Catalog>;
  /** Old files wait here after an update. It is not in the servers folder, so nothing loads them by mistake. */
  undoDir: string;
  log: (message: string) => void;
}

export function modFolder(software: Software): 'mods' | 'plugins' | null {
  if (software === 'fabric' || software === 'neoforge' || software === 'forge') return 'mods';
  return software === 'paper' || software === 'purpur' ? 'plugins' : null;
}

const isEnabled = (file: string) => !file.endsWith(DISABLED);
const enabledName = (file: string) => (isEnabled(file) ? file : file.slice(0, -DISABLED.length));
const otherName = (file: string) => (isEnabled(file) ? file + DISABLED : enabledName(file));
const plural = (count: number, kind: 'mods' | 'plugins') => `${count} ${count === 1 ? kind.slice(0, -1) : kind}`;

/** Mods and plugins of all servers. The files in the folder are the truth, the database only remembers what they are. */
export class Mods {
  private readonly options: ModsOptions;
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly refreshing = new Map<string, { withUpdates: boolean; work: Promise<string | null> }>();

  constructor(options: ModsOptions) {
    this.options = options;
  }

  // Looking

  async list(serverId: string): Promise<ModList> {
    const { store } = this.options;
    await this.scan(serverId);
    const { mods_checked_at: checkedAt } = this.checked(serverId);
    const isOld = checkedAt === null || checkedAt < Date.now() - CHECK_AGAIN_MS;
    const problem = isOld || this.rows(serverId).some((row) => !row.identified) ? await this.refresh(serverId, isOld) : null;
    return this.view(store.get(serverId), problem);
  }

  /** Asks the catalogues about every file and looks for newer versions. Returns how many there are. */
  async check(serverId: string): Promise<number> {
    await this.scan(serverId);
    const problem = await this.refresh(serverId, true);
    if (problem) throw conflict(problem, 'source-down');
    return this.options.store.modUpdates(serverId);
  }

  async search(serverId: string, source: CatalogSource, query: string, offset: number): Promise<ModSearch> {
    const { target } = this.place(serverId);
    const found = await this.catalog(serverId, source).search(target(), query, offset, SEARCH_PAGE);
    const installed = this.installed(serverId, source);
    return {
      total: found.total,
      hits: found.hits.map((hit) => ({
        projectId: hit.id,
        title: hit.title,
        author: hit.author,
        description: hit.description,
        downloads: hit.downloads,
        iconUrl: hit.iconUrl,
        pageUrl: hit.pageUrl,
        installed: installed.has(hit.id),
      })),
    };
  }

  /** What has to be installed together with one mod. */
  async plan(serverId: string, source: CatalogSource, projectId: string): Promise<ModPlan> {
    const { target } = this.place(serverId);
    const catalog = this.catalog(serverId, source);
    const wanted = await catalog.version(target(), projectId, null);
    if (!wanted) throw conflict('It has no version for this server.', 'no-version');
    if (!wanted.file) throw conflict('Its author offers the file only on another website. Download it there and upload it here.', 'external');

    const versions = new Map([[wanted.projectId, wanted]]);
    const missing: { projectId: string | null; name: string | null }[] = [];
    const installed = this.installed(serverId, source);
    const names = new Set(this.rows(serverId).map((row) => row.name.toLowerCase()));
    const queue = [...wanted.needs];
    for (let need = queue.shift(); need && versions.size < MAX_NEEDS; need = queue.shift()) {
      if (need.projectId !== null && (versions.has(need.projectId) || installed.has(need.projectId))) continue;
      if (need.name !== null && names.has(need.name.toLowerCase())) continue;
      const version = need.projectId === null && need.versionId === null ? null : await catalog.version(target(), need.projectId ?? '', need.versionId);
      if (version && (versions.has(version.projectId) || installed.has(version.projectId))) continue;
      if (version?.file) {
        versions.set(version.projectId, version);
        queue.push(...version.needs);
      } else {
        missing.push(need);
      }
    }
    const projects = await catalog.projects([...versions.keys(), ...missing.flatMap((need) => need.projectId ?? [])]);
    return {
      items: [...versions.values()].map((version) => ({
        projectId: version.projectId,
        versionId: version.id,
        title: projects.get(version.projectId)?.title ?? version.file!.name,
        iconUrl: projects.get(version.projectId)?.iconUrl ?? null,
        version: version.number,
        channel: version.channel,
      })),
      missing: [...new Set(missing.map((need) => projects.get(need.projectId ?? '')?.title ?? need.name ?? 'something the source does not name'))],
    };
  }

  // Changing

  async install(serverId: string, source: CatalogSource, items: { projectId: string; versionId: string }[]): Promise<Job> {
    const { target } = this.place(serverId);
    const catalog = this.catalog(serverId, source);
    await this.scan(serverId);
    const installed = this.installed(serverId, source);
    const projects = await catalog.projects(items.map((item) => item.projectId));
    const changes: Change[] = [];
    for (const item of items) {
      const version = await catalog.version(target(), item.projectId, item.versionId);
      const project = projects.get(item.projectId) ?? null;
      const title = project?.title ?? version?.file?.name ?? item.projectId;
      if (!version?.file || version.projectId !== item.projectId) throw conflict(`${title} has no version for this server.`, 'no-version');
      if (installed.has(version.projectId)) throw conflict(`${title} is already installed.`, 'installed');
      changes.push({ old: null, version, title, project });
    }
    const title = changes.length === 1 ? `Installing ${changes[0]!.title}` : `Installing ${changes[0]!.title} and ${changes.length - 1} more`;
    return this.startJob(serverId, title, async (job) => {
      await this.replace(serverId, job, changes);
      return changes.length === 1 ? `Installed ${changes[0]!.title}.` : `Installed ${changes.map((change) => change.title).join(', ')}.`;
    });
  }

  /** Updates the given files, or everything that has a newer version. */
  async update(serverId: string, files: string[] | null): Promise<Job> {
    const { kind } = this.place(serverId);
    const rows = await this.scan(serverId);
    const changes = rows
      .filter((row) => row.latest !== null && (files === null || files.includes(row.file)))
      .map((row): Change => ({ old: row, version: JSON.parse(row.latest!) as CatalogVersion, title: row.name, project: null }));
    if (changes.length === 0) throw conflict('Everything is up to date.', 'up-to-date');
    const external = changes.find((change) => !change.version.file);
    if (external && changes.length === 1) throw conflict(`The author of ${external.title} offers the new version only on another website.`, 'external');
    const possible = changes.filter((change) => change.version.file);
    const what = possible.length === 1 ? possible[0]!.title : plural(possible.length, kind);
    return this.startJob(serverId, `Updating ${what}`, async (job) => {
      await this.replace(serverId, job, possible);
      const missing = await this.newNeeds(serverId, possible).catch(() => []);
      return `Updated ${what}.${missing.length > 0 ? ` Now also needed: ${missing.join(', ')}.` : ''}`;
    });
  }

  /** Puts back the files from before the last update. */
  async undo(serverId: string): Promise<Job> {
    this.place(serverId);
    if (!(await this.readUndo(serverId))) throw conflict('There is no update to take back.', 'no-undo');
    return this.startJob(serverId, 'Taking back the last update', async () => {
      await this.exclusive(serverId, () => this.putBack(serverId, false));
      return 'The files from before the update are back.';
    });
  }

  async setEnabled(serverId: string, file: string, enabled: boolean): Promise<Mod> {
    const row = await this.exclusive(serverId, async () => {
      const row = await this.find(serverId, file);
      if (isEnabled(file) === enabled) return row;
      const dir = await this.folder(serverId);
      const target = otherName(file);
      if (await exists(path.join(dir, target))) throw conflict(`There is already a file named ${target}.`, 'file-exists');
      await rename(path.join(dir, file), path.join(dir, target));
      return this.remember(serverId, dir, target, row);
    });
    this.changed(serverId);
    return toMod(row);
  }

  async remove(serverId: string, file: string): Promise<string> {
    const name = await this.exclusive(serverId, async () => {
      const row = await this.find(serverId, file);
      await unlink(path.join(await this.folder(serverId), file));
      this.forget(serverId, file);
      return row.name;
    });
    this.changed(serverId);
    return name;
  }

  async upload(serverId: string, name: string, overwrite: boolean, content: Readable): Promise<void> {
    const { kind } = this.place(serverId);
    if (!name.toLowerCase().endsWith(JAR) || !FILE_NAME.test(name)) throw badRequest(`Only .jar files belong to ${kind}.`);
    await this.withStaging(serverId, async (staging) => {
      await uploadFile(staging, '', name, true, content);
      const staged = path.join(staging, name);
      if ((await readJar(staged, [])) === null) throw badRequest(`${name} is damaged or is not a real .jar file.`);
      await this.exclusive(serverId, async () => {
        this.options.jobs.assertIdle(serverId, this.options.store.get(serverId).name);
        const dir = await this.folder(serverId, true);
        const existing = (await Promise.all([name, name + DISABLED].map(async (file) => ((await exists(path.join(dir, file))) ? file : null)))).filter((file) => file !== null);
        if (existing.length > 0 && !overwrite) throw conflict(`${name} already exists. Replace it?`, 'file-exists');
        await rename(staged, path.join(dir, name));
        if (existing.includes(name + DISABLED)) await rm(path.join(dir, name + DISABLED), { force: true });
      });
    });
    this.changed(serverId);
  }

  /** After a restart of the web: a half done update goes back to how it was. */
  async cleanUp(interrupted: InterruptedJob[]): Promise<void> {
    const { store, undoDir, log } = this.options;
    for (const job of interrupted) {
      if (job.kind !== JOB_KIND || !job.serverId || !store.find(job.serverId) || !(job.data as { replacing?: boolean } | null)?.replacing) continue;
      await this.putBack(job.serverId, true).catch((error: unknown) => log(`Could not put back the files of ${job.serverId}: ${errorMessage(error)}`));
    }
    for (const name of await readdir(store.serversDir).catch(() => [])) {
      if (name.startsWith(STAGING_PREFIX)) await rm(path.join(store.serversDir, name), { recursive: true, force: true }).catch(() => undefined);
    }
    for (const name of await readdir(undoDir).catch(() => [])) {
      if (!store.find(name)) await rm(path.join(undoDir, name), { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // The files

  private startJob(serverId: string, title: string, work: (job: JobHandle) => Promise<string>): Job {
    const { jobs, store } = this.options;
    return jobs.start({ serverId, serverName: store.get(serverId).name, kind: JOB_KIND, title }, async (job) => {
      try {
        return await work(job);
      } finally {
        this.changed(serverId);
      }
    });
  }

  /** Downloads everything first, so a source that fails in the middle changes nothing. */
  private async replace(serverId: string, job: JobHandle, changes: Change[]): Promise<void> {
    await this.withStaging(serverId, async (staging) => {
      for (const [index, { title, version }] of changes.entries()) {
        const show = (fraction: number | null) => job.update(`Downloading ${title}…`, (index + (fraction ?? 0)) / changes.length);
        show(0);
        await downloadFile(path.join(staging, String(index)), { url: version.file!.url, ...version.file!.checksum, maxBytes: MAX_JAR_BYTES, onProgress: show });
      }
      job.update('Putting the files in place…', null);
      await this.exclusive(serverId, async () => {
        const dir = await this.folder(serverId, true);
        const replaced = new Set(changes.flatMap((change) => change.old?.file ?? []));
        const taken = new Set((await readdir(dir)).filter((file) => !replaced.has(file)).map(enabledName));
        const names = changes.map(({ old, version, title }) => {
          const name = fileName(version);
          if (taken.has(name)) throw conflict(`${title} cannot be saved, because there is already another file named ${name}.`, 'file-exists');
          taken.add(name);
          return old && !isEnabled(old.file) ? name + DISABLED : name;
        });
        const isUpdate = changes.some((change) => change.old !== null);
        if (isUpdate) await this.saveUndo(serverId, dir, changes, names);
        const placed: string[] = [];
        try {
          if (isUpdate) job.remember({ replacing: true });
          for (const [index, change] of changes.entries()) {
            const name = names[index]!;
            await rename(path.join(staging, String(index)), path.join(dir, name));
            placed.push(name);
            if (change.old && change.old.file !== name) await unlink(path.join(dir, change.old.file));
            await this.rememberVersion(serverId, dir, name, change);
          }
        } catch (error) {
          if (isUpdate) await this.putBack(serverId, true);
          else for (const name of placed) await rm(path.join(dir, name), { force: true });
          throw error;
        }
      });
    });
  }

  private async saveUndo(serverId: string, dir: string, changes: Change[], names: string[]): Promise<void> {
    const target = path.join(this.options.undoDir, serverId);
    const fresh = `${target}.new`;
    await rm(fresh, { recursive: true, force: true });
    await mkdir(fresh, { recursive: true });
    const items = changes.map((change, index) => ({ old: change.old!, file: names[index]! }));
    for (const { old } of items) await copyFile(path.join(dir, old.file), path.join(fresh, old.file));
    await writeFileAtomic(path.join(fresh, UNDO_FILE), JSON.stringify({ at: Date.now(), items } satisfies Undo));
    await rm(target, { recursive: true, force: true });
    await rename(fresh, target);
  }

  private readUndo(serverId: string): Promise<Undo | null> {
    return readJsonIfExists<Undo>(path.join(this.options.undoDir, serverId, UNDO_FILE)).catch(() => null);
  }

  /** What was removed since the update stays removed, unless the update itself did not finish. */
  private async putBack(serverId: string, unfinished: boolean): Promise<void> {
    const kept = path.join(this.options.undoDir, serverId);
    const undo = await this.readUndo(serverId);
    if (!undo) return;
    const dir = await this.folder(serverId, true);
    for (const { old, file } of undo.items) {
      const present = (await Promise.all([file, otherName(file)].map(async (name) => ((await exists(path.join(dir, name))) ? name : null)))).filter((name) => name !== null);
      if (present.length === 0 && !unfinished) continue;
      const temporary = path.join(dir, `.${old.file}.back`);
      await copyFile(path.join(kept, old.file), temporary);
      await rename(temporary, path.join(dir, old.file));
      for (const name of present) {
        if (name === old.file) continue;
        await unlink(path.join(dir, name));
        this.forget(serverId, name);
      }
      await this.remember(serverId, dir, old.file, old);
    }
    await rm(kept, { recursive: true, force: true });
  }

  /** Same disk as the servers, so finished files only change their place. */
  private async withStaging(serverId: string, work: (staging: string) => Promise<void>): Promise<void> {
    const staging = await mkdtemp(path.join(this.options.store.serversDir, `${STAGING_PREFIX}${serverId}-`));
    try {
      await work(staging);
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async folder(serverId: string, create = false): Promise<string> {
    const root = this.options.store.dir(serverId);
    const dir = await resolveInside(root, this.place(serverId).kind);
    if (create) await mkdir(dir, { recursive: true });
    return dir;
  }

  /** Work with the files of one server goes one after another. */
  private exclusive<T>(serverId: string, work: () => Promise<T>): Promise<T> {
    const result = (this.queues.get(serverId) ?? Promise.resolve()).then(work, work);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(serverId, settled);
    void settled.then(() => {
      if (this.queues.get(serverId) === settled) this.queues.delete(serverId);
    });
    return result;
  }

  /** Reads the folder. Only new and changed files are opened. */
  private scan(serverId: string): Promise<Row[]> {
    return this.exclusive(serverId, () => this.readFolder(serverId));
  }

  /** Only for work that already holds the server's queue, `scan` would wait for itself there. */
  private async readFolder(serverId: string): Promise<Row[]> {
    const dir = await this.folder(serverId);
    const known = new Map(this.rows(serverId).map((row) => [row.file, row]));
    const present = new Set<string>();
    const names = await readdir(dir).catch((error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    });
    for (const file of names) {
      if (file.startsWith('.') || !enabledName(file).toLowerCase().endsWith(JAR)) continue;
      const info = await lstat(path.join(dir, file)).catch(() => null);
      if (!info?.isFile()) continue;
      present.add(file);
      const isSame = (row: Row | undefined) => row?.size === info.size && row.modified_at === Math.round(info.mtimeMs);
      if (isSame(known.get(file))) continue;
      const renamed = known.get(otherName(file));
      if (renamed && isSame(renamed)) await this.remember(serverId, dir, file, renamed);
      else await this.read(serverId, dir, file);
    }
    for (const file of known.keys()) if (!present.has(file)) this.forget(serverId, file);
    return this.rows(serverId);
  }

  private async read(serverId: string, dir: string, file: string): Promise<void> {
    const full = path.join(dir, file);
    const hashes = await hashFile(full);
    const twin = this.options.db.prepare('SELECT * FROM mods WHERE sha512 = ? AND identified = 1 LIMIT 1').get(hashes.sha512) as Row | undefined;
    const described = twin ?? { ...(await describe(full, file)), side: null, source: 'manual' as const, project_id: null, version_id: null, channel: null, published_at: null, icon_url: null, page_url: null, identified: 0 };
    await this.remember(serverId, dir, file, { ...described, ...hashes, latest: null });
  }

  // What is known about them

  /** Finds out what the unknown files are and, when asked to, looks for newer versions. Returns what went wrong. */
  private refresh(serverId: string, withUpdates: boolean): Promise<string | null> {
    const running = this.refreshing.get(serverId);
    if (running) return withUpdates && !running.withUpdates ? running.work.then(() => this.refresh(serverId, true)) : running.work;
    const work = (async () => {
      const problems: string[] = [];
      const attempt = async (step: () => Promise<void>) => {
        await step().catch((error: unknown) => problems.push(errorMessage(error)));
      };
      const isUnknown = (row: Row) => row.source === 'manual' && (withUpdates || !row.identified);
      const asked = this.rows(serverId).filter(isUnknown);
      for (const source of this.sources(serverId)) {
        const unknown = this.rows(serverId).filter(isUnknown);
        if (unknown.length > 0) await attempt(() => this.identify(source, unknown));
      }
      if (problems.length === 0) for (const row of asked) this.change(serverId, row.sha512, { identified: 1 });
      if (withUpdates && this.options.store.get(serverId).mcVersion !== null) {
        for (const source of this.sources(serverId)) await attempt(() => this.findUpdates(serverId, source));
        if (problems.length === 0) this.options.db.prepare('UPDATE servers SET mods_checked_at = ? WHERE id = ?').run(Date.now(), serverId);
      }
      this.options.servers.touch();
      return problems[0] ?? null;
    })().finally(() => this.refreshing.delete(serverId));
    this.refreshing.set(serverId, { withUpdates, work });
    return work;
  }

  private async identify(source: CatalogSource, rows: Row[]): Promise<void> {
    const catalog = this.options.catalogs[source];
    const versions = await catalog.identify(rows);
    const projects = await catalog.projects([...versions.values()].map((version) => version.projectId));
    for (const row of rows) {
      const version = versions.get(row.sha512);
      if (version) this.change(row.server_id, row.sha512, describeVersion(version, projects.get(version.projectId) ?? null, row));
    }
  }

  private async findUpdates(serverId: string, source: CatalogSource): Promise<void> {
    const rows = this.rows(serverId).filter((row) => row.source === source && row.project_id !== null);
    if (rows.length === 0) return;
    const newest = await this.options.catalogs[source].newest(
      this.place(serverId).target(),
      rows.map((row) => ({ sha512: row.sha512, sha256: row.sha256, projectId: row.project_id!, channel: row.channel })),
    );
    for (const row of rows) {
      const version = newest.get(row.sha512);
      const isNewer = version && version.id !== row.version_id && version.publishedAt > (row.published_at ?? 0);
      this.change(serverId, row.sha512, { latest: isNewer ? JSON.stringify(version) : null });
    }
  }

  /** Names of what the new versions need and the server does not have. */
  private async newNeeds(serverId: string, changes: Change[]): Promise<string[]> {
    const missing: string[] = [];
    for (const source of this.sources(serverId)) {
      const installed = this.installed(serverId, source);
      const names = new Set(this.rows(serverId).map((row) => row.name.toLowerCase()));
      const needs = changes
        .filter((change) => change.version.source === source)
        .flatMap((change) => change.version.needs)
        .filter((need) => need.projectId !== null && !installed.has(need.projectId) && !names.has((need.name ?? '').toLowerCase()));
      const projects = await this.options.catalogs[source].projects(needs.map((need) => need.projectId!));
      missing.push(...[...projects.values()].map((project) => project.title));
    }
    return missing;
  }

  private place(serverId: string): { record: ServerRecord; kind: 'mods' | 'plugins'; target: () => Target } {
    const record = this.options.store.get(serverId);
    const kind = modFolder(record.software);
    if (!kind) throw conflict('This server does not use mods or plugins.', 'no-mods');
    return {
      record,
      kind,
      target: () => {
        if (record.mcVersion === null) throw conflict('The Minecraft version of this server is not known.', 'unknown-version');
        return { software: record.software, mcVersion: record.mcVersion };
      },
    };
  }

  private sources(serverId: string): CatalogSource[] {
    return this.place(serverId).kind === 'plugins' ? ['modrinth', 'hangar'] : ['modrinth'];
  }

  private catalog(serverId: string, source: CatalogSource): Catalog {
    if (!this.sources(serverId).includes(source)) throw badRequest('Hangar only has plugins.');
    return this.options.catalogs[source];
  }

  private installed(serverId: string, source: CatalogSource): Set<string> {
    return new Set(this.rows(serverId).flatMap((row) => (row.source === source && row.project_id !== null ? [row.project_id] : [])));
  }

  private rows(serverId: string): Row[] {
    return this.options.db.prepare('SELECT * FROM mods WHERE server_id = ? ORDER BY name COLLATE NOCASE, file').all(serverId) as Row[];
  }

  private async find(serverId: string, file: string): Promise<Row> {
    // The table knows nothing about files that were added since the folder was last read.
    const row = (await this.readFolder(serverId)).find((entry) => entry.file === file);
    if (!row || !(await exists(path.join(await this.folder(serverId), file)))) throw notFound('That file does not exist any more.');
    return row;
  }

  private async rememberVersion(serverId: string, dir: string, file: string, change: Change): Promise<void> {
    const full = path.join(dir, file);
    const { old, project, version } = change;
    const about = describeVersion(version, project, old);
    await this.remember(serverId, dir, file, { ...about, ...(await hashFile(full)), identified: 1 });
    if (old && old.file !== file) this.forget(serverId, old.file);
  }

  /** Writes down what a file is. A row under the other name of the same file goes away. */
  private async remember(serverId: string, dir: string, file: string, about: Omit<Row, 'server_id' | 'file' | 'size' | 'modified_at'>): Promise<Row> {
    const info = await lstat(path.join(dir, file));
    const row: Row = { ...about, server_id: serverId, file, size: info.size, modified_at: Math.round(info.mtimeMs) };
    this.options.db.prepare(`INSERT OR REPLACE INTO mods (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map((column) => `@${column}`).join(', ')})`).run(row);
    if (!(await exists(path.join(dir, otherName(file))))) this.forget(serverId, otherName(file));
    return row;
  }

  private change(serverId: string, sha512: string, changes: Partial<Row>): void {
    const columns = Object.keys(changes).filter((key) => (COLUMNS as readonly string[]).includes(key));
    this.options.db
      .prepare(`UPDATE mods SET ${columns.map((column) => `${column} = @${column}`).join(', ')} WHERE server_id = @server_id AND sha512 = @sha512`)
      .run({ ...changes, server_id: serverId, sha512 });
  }

  private forget(serverId: string, file: string): void {
    this.options.db.prepare('DELETE FROM mods WHERE server_id = ? AND file = ?').run(serverId, file);
  }

  private checked(serverId: string): { mods_checked_at: number | null } {
    return this.options.db.prepare('SELECT mods_checked_at FROM servers WHERE id = ?').get(serverId) as { mods_checked_at: number | null };
  }

  private async view(record: ServerRecord, problem: string | null): Promise<ModList> {
    const undo = await this.readUndo(record.id);
    return {
      kind: this.place(record.id).kind,
      sources: this.sources(record.id),
      items: this.rows(record.id).map(toMod),
      checkedAt: this.checked(record.id).mods_checked_at,
      undo: undo && { at: undo.at, count: undo.items.length },
      problem,
    };
  }

  private changed(serverId: string): void {
    const { servers, store } = this.options;
    if (store.find(serverId) && servers.isUp(serverId)) store.update(serverId, { needsRestart: true });
    servers.touch();
  }
}

function toMod(row: Row): Mod {
  return {
    file: row.file,
    enabled: isEnabled(row.file),
    name: row.name,
    version: row.version,
    source: row.source,
    projectId: row.project_id,
    versionId: row.version_id,
    side: row.side,
    iconUrl: row.icon_url,
    pageUrl: row.page_url,
    update: row.latest === null ? null : (JSON.parse(row.latest) as CatalogVersion).number,
  };
}

/** The details of a project stay from the row before when only its version changes. */
function describeVersion(version: CatalogVersion, project: CatalogProject | null, before: Row | null) {
  return {
    name: project?.title ?? before?.name ?? version.file?.name ?? version.projectId,
    version: version.number,
    side: version.side ?? project?.side ?? before?.side ?? null,
    source: version.source,
    project_id: version.projectId,
    version_id: version.id,
    channel: version.channel,
    published_at: version.publishedAt,
    icon_url: project?.iconUrl ?? before?.icon_url ?? null,
    page_url: project?.pageUrl ?? before?.page_url ?? null,
    identified: 1,
    latest: null,
  };
}

/** The name comes from the internet, so anything unusual is replaced by a name made here. */
function fileName(version: CatalogVersion): string {
  const name = version.file!.name;
  if (name.toLowerCase().endsWith(JAR) && FILE_NAME.test(name)) return name;
  return `${version.source}-${version.projectId}-${version.id}`.replace(/[^\w-]/g, '_') + JAR;
}

async function hashFile(file: string): Promise<{ sha512: string; sha256: string }> {
  const sha512 = createHash('sha512');
  const sha256 = createHash('sha256');
  for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) {
    sha512.update(chunk);
    sha256.update(chunk);
  }
  return { sha512: sha512.digest('hex'), sha256: sha256.digest('hex') };
}

/** What the jar says about itself. Used for files that no catalogue knows. */
async function describe(full: string, file: string): Promise<{ name: string; version: string | null }> {
  const inside = (await readJar(full, DESCRIPTIONS)) ?? new Map<string, string>();
  const fallback = enabledName(file).slice(0, -JAR.length);
  const pick = (name: string | undefined, version: string | undefined) => ({
    name: (name?.trim() || fallback).slice(0, 200),
    version: (version?.includes('${') ? manifestValue(inside.get('META-INF/MANIFEST.MF'), 'Implementation-Version') : version?.trim())?.slice(0, 100) || null,
  });
  const fabric = inside.get('fabric.mod.json');
  if (fabric) {
    try {
      const { name, id, version } = JSON.parse(fabric) as Record<string, unknown>;
      return pick(String(name ?? id ?? ''), version === undefined ? undefined : String(version));
    } catch {
      return pick(undefined, undefined);
    }
  }
  const toml = inside.get('META-INF/neoforge.mods.toml') ?? inside.get('META-INF/mods.toml');
  if (toml) {
    const mod = toml.slice(Math.max(toml.indexOf('[[mods]]'), 0));
    const value = (key: string) => new RegExp(`^\\s*${key}\\s*=\\s*(["'])(.*?)\\1`, 'm').exec(mod)?.[2];
    return pick(value('displayName'), value('version'));
  }
  const yaml = inside.get('paper-plugin.yml') ?? inside.get('plugin.yml');
  const value = (key: string) => new RegExp(`^${key}:\\s*(["']?)(.*?)\\1\\s*(?:#.*)?$`, 'm').exec(yaml ?? '')?.[2];
  return pick(value('name'), value('version'));
}
