import { z } from 'zod';
import { CatalogClient, inParallel, secureUrl, type Catalog, type CatalogProject, type CatalogVersion, type Hashes, type Installed, type Target } from './catalog.ts';

const API = 'https://hangar.papermc.io/api/v1';
const PLATFORM = 'PAPER';
const RELEASE = 'Release';
const PAGE = 25;
/** How far back an installed file is looked for. */
const PAGES = 8;
const AT_ONCE = 4;

const Project = z.object({
  id: z.number(),
  name: z.string(),
  namespace: z.object({ owner: z.string(), slug: z.string() }),
  description: z.string().nullish(),
  avatarUrl: z.string().nullish(),
  stats: z.object({ downloads: z.number() }),
});
const Page = z.object({ count: z.number() });
const Version = z.object({
  id: z.number(),
  projectId: z.number(),
  name: z.string(),
  createdAt: z.string(),
  channel: z.object({ name: z.string() }),
  downloads: z.record(
    z.string(),
    z.object({ fileInfo: z.object({ name: z.string(), sha256Hash: z.string() }).nullish(), externalUrl: z.string().nullish(), downloadUrl: z.string().nullish() }),
  ),
  pluginDependencies: z.record(z.string(), z.array(z.object({ name: z.string(), projectId: z.number().nullish(), required: z.boolean() }))).nullish(),
});
type Version = z.output<typeof Version>;
const Versions = z.object({ pagination: Page, result: z.array(Version) });

export class Hangar implements Catalog {
  readonly title = 'Hangar';
  private readonly client = new CatalogClient('Hangar', API);

  async search(target: Target, query: string, offset: number, limit: number) {
    const parameters = new URLSearchParams({ platform: PLATFORM, version: target.mcVersion, offset: String(offset), limit: String(Math.min(limit, PAGE)) });
    if (query) parameters.set('query', query);
    else parameters.set('sort', '-downloads');
    const found = await this.client.get(`/projects?${parameters}`, z.object({ pagination: Page, result: z.array(Project) }));
    return {
      total: found?.pagination.count ?? 0,
      hits: (found?.result ?? []).map((project) => ({
        ...toProject(project),
        author: project.namespace.owner,
        description: project.description ?? '',
        downloads: project.stats.downloads,
      })),
    };
  }

  /** Hangar tells only the project of a file, so its version is found by going through the list. */
  async identify(files: Hashes[]): Promise<Map<string, CatalogVersion>> {
    const found = new Map<string, CatalogVersion>();
    await inParallel(files, AT_ONCE, async (file) => {
      const project = await this.client.get(`/versions/hash/${file.sha256}`, Project);
      if (!project) return;
      for (let page = 0; page < PAGES; page++) {
        const versions = await this.versions(project.id, { offset: page * PAGE, limit: PAGE });
        const version = versions.find((entry) => entry.downloads[PLATFORM]?.fileInfo?.sha256Hash === file.sha256);
        if (version) found.set(file.sha512, toVersion(version));
        if (version || versions.length < PAGE) return;
      }
    });
    return found;
  }

  async projects(ids: string[]): Promise<Map<string, CatalogProject>> {
    const projects = new Map<string, CatalogProject>();
    await inParallel([...new Set(ids)], AT_ONCE, async (id) => {
      const project = await this.client.get(`/projects/${encodeURIComponent(id)}`, Project);
      if (project) projects.set(id, toProject(project));
    });
    return projects;
  }

  async newest(target: Target, files: Installed[]): Promise<Map<string, CatalogVersion>> {
    const newest = new Map<string, CatalogVersion>();
    await inParallel(files, AT_ONCE, async (file) => {
      const isRelease = file.channel === null || file.channel === RELEASE.toLowerCase();
      const [version] = await this.versions(Number(file.projectId), { target, limit: 1, ...(isRelease ? { channel: RELEASE } : {}) });
      if (version) newest.set(file.sha512, toVersion(version));
    });
    return newest;
  }

  async version(target: Target, projectId: string): Promise<CatalogVersion | null> {
    const id = Number(projectId);
    const [release] = await this.versions(id, { target, limit: 1, channel: RELEASE });
    const [version] = release ? [release] : await this.versions(id, { target, limit: 1 });
    return version ? toVersion(version) : null;
  }

  private async versions(projectId: number, options: { target?: Target; limit: number; offset?: number; channel?: string }): Promise<Version[]> {
    const parameters = new URLSearchParams({ platform: PLATFORM, limit: String(options.limit), offset: String(options.offset ?? 0) });
    if (options.target) parameters.set('platformVersion', options.target.mcVersion);
    if (options.channel) parameters.set('channel', options.channel);
    return (await this.client.get(`/projects/${projectId}/versions?${parameters}`, Versions))?.result ?? [];
  }
}

function toProject(project: z.output<typeof Project>): CatalogProject {
  const { owner, slug } = project.namespace;
  return {
    id: String(project.id),
    title: project.name,
    iconUrl: secureUrl(project.avatarUrl),
    pageUrl: `https://hangar.papermc.io/${encodeURIComponent(owner)}/${encodeURIComponent(slug)}`,
    side: null,
  };
}

function toVersion(version: Version): CatalogVersion {
  const download = version.downloads[PLATFORM];
  return {
    source: 'hangar',
    projectId: String(version.projectId),
    id: String(version.id),
    number: version.name,
    channel: version.channel.name.toLowerCase(),
    publishedAt: Date.parse(version.createdAt) || 0,
    side: null,
    file: download?.fileInfo && download.downloadUrl ? { name: download.fileInfo.name, url: download.downloadUrl, checksum: { sha256: download.fileInfo.sha256Hash } } : null,
    needs: (version.pluginDependencies?.[PLATFORM] ?? [])
      .filter((entry) => entry.required)
      .map((entry) => ({ projectId: entry.projectId ? String(entry.projectId) : null, versionId: null, name: entry.name })),
  };
}
