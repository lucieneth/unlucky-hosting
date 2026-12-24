import { z } from 'zod';
import type { Software } from '../shared/api.ts';
import { CatalogClient, secureUrl, type Catalog, type CatalogProject, type CatalogVersion, type Hashes, type Installed, type Target } from './catalog.ts';

const API = 'https://api.modrinth.com/v2';
/** Project ids travel in the address, which must not get too long. */
const PROJECTS_AT_ONCE = 100;
const STABILITY = ['release', 'beta', 'alpha'];

const LOADERS: Partial<Record<Software, string[]>> = {
  fabric: ['fabric'],
  neoforge: ['neoforge'],
  forge: ['forge'],
  paper: ['paper', 'spigot', 'bukkit'],
  purpur: ['purpur', 'paper', 'spigot', 'bukkit'],
};

const Version = z.object({
  id: z.string(),
  project_id: z.string(),
  version_number: z.string(),
  version_type: z.string(),
  date_published: z.string(),
  environment: z.string().nullish(),
  loaders: z.array(z.string()),
  game_versions: z.array(z.string()),
  dependencies: z.array(
    z.object({ version_id: z.string().nullish(), project_id: z.string().nullish(), file_name: z.string().nullish(), dependency_type: z.string() }),
  ),
  files: z.array(z.object({ hashes: z.object({ sha512: z.string() }), url: z.string(), filename: z.string(), primary: z.boolean() })),
});
const Project = z.object({ id: z.string(), slug: z.string().nullish(), title: z.string(), icon_url: z.string().nullish(), server_side: z.string().nullish(), client_side: z.string().nullish() });
const Search = z.object({
  total_hits: z.number(),
  hits: z.array(
    z.object({
      project_id: z.string(),
      slug: z.string().nullish(),
      title: z.string(),
      author: z.string(),
      description: z.string(),
      icon_url: z.string().nullish(),
      downloads: z.number(),
    }),
  ),
});

export class Modrinth implements Catalog {
  readonly title = 'Modrinth';
  private readonly client = new CatalogClient('Modrinth', API);

  async search(target: Target, query: string, offset: number, limit: number) {
    const isPlugin = target.software === 'paper' || target.software === 'purpur';
    const facets = [
      [isPlugin ? 'all_project_types:plugin' : 'project_type:mod'],
      loadersOf(target).map((loader) => `categories:${loader}`),
      [`versions:${target.mcVersion}`],
      // Mods that only do something on the computer of a player.
      ...(isPlugin ? [] : [['environment!=client_only'], ['environment!=singleplayer_only'], ['server_side!=unsupported']]),
    ];
    const parameters = new URLSearchParams({ query, facets: JSON.stringify(facets), offset: String(offset), limit: String(limit), index: query ? 'relevance' : 'downloads' });
    const found = await this.client.get(`/search?${parameters}`, Search);
    return {
      total: found?.total_hits ?? 0,
      hits: (found?.hits ?? []).map((hit) => ({
        ...toProject({ id: hit.project_id, slug: hit.slug, title: hit.title, icon_url: hit.icon_url }),
        author: hit.author,
        description: hit.description,
        downloads: hit.downloads,
      })),
    };
  }

  async identify(files: Hashes[]): Promise<Map<string, CatalogVersion>> {
    if (files.length === 0) return new Map();
    const found = await this.client.post('/version_files', { hashes: files.map((file) => file.sha512), algorithm: 'sha512' }, z.record(z.string(), Version));
    return new Map(Object.entries(found ?? {}).map(([hash, version]) => [hash, toVersion(version, hash)]));
  }

  async projects(ids: string[]): Promise<Map<string, CatalogProject>> {
    const projects = new Map<string, CatalogProject>();
    const sorted = [...new Set(ids)].sort();
    for (let start = 0; start < sorted.length; start += PROJECTS_AT_ONCE) {
      const part = sorted.slice(start, start + PROJECTS_AT_ONCE);
      for (const project of (await this.client.get(`/projects?ids=${encodeURIComponent(JSON.stringify(part))}`, z.array(Project))) ?? []) {
        projects.set(project.id, toProject(project));
      }
    }
    return projects;
  }

  async newest(target: Target, files: Installed[]): Promise<Map<string, CatalogVersion>> {
    const newest = new Map<string, CatalogVersion>();
    for (const [index, channel] of STABILITY.entries()) {
      const group = files.filter((file) => (STABILITY.includes(file.channel ?? '') ? file.channel : 'release') === channel);
      if (group.length === 0) continue;
      const found = await this.client.post(
        '/version_files/update',
        {
          hashes: group.map((file) => file.sha512),
          algorithm: 'sha512',
          loaders: loadersOf(target),
          game_versions: [target.mcVersion],
          version_types: STABILITY.slice(0, index + 1),
        },
        z.record(z.string(), Version),
      );
      for (const [hash, version] of Object.entries(found ?? {})) newest.set(hash, toVersion(version));
    }
    return newest;
  }

  async version(target: Target, projectId: string, versionId: string | null): Promise<CatalogVersion | null> {
    const fits = (version: z.output<typeof Version>) =>
      version.game_versions.includes(target.mcVersion) && version.loaders.some((loader) => loadersOf(target).includes(loader));
    if (versionId !== null) {
      const exact = await this.client.get(`/version/${encodeURIComponent(versionId)}`, Version);
      if (exact && fits(exact)) return toVersion(exact);
      projectId ||= exact?.project_id ?? '';
    }
    if (!projectId) return null;
    const parameters = new URLSearchParams({
      loaders: JSON.stringify(loadersOf(target)),
      game_versions: JSON.stringify([target.mcVersion]),
      include_changelog: 'false',
    });
    const versions = ((await this.client.get(`/project/${encodeURIComponent(projectId)}/version?${parameters}`, z.array(Version))) ?? []).filter(fits).map((version) => toVersion(version));
    versions.sort((a, b) => b.publishedAt - a.publishedAt);
    for (const channel of STABILITY) {
      const version = versions.find((entry) => entry.channel === channel);
      if (version) return version;
    }
    return versions[0] ?? null;
  }
}

function loadersOf(target: Target): string[] {
  // The first NeoForge was still able to load mods made for Forge.
  if (target.software === 'neoforge' && target.mcVersion === '1.20.1') return ['neoforge', 'forge'];
  return LOADERS[target.software] ?? [];
}

function toProject(project: Partial<z.output<typeof Project>> & { id: string; title: string }): CatalogProject {
  return {
    id: project.id,
    title: project.title,
    iconUrl: secureUrl(project.icon_url),
    pageUrl: `https://modrinth.com/project/${encodeURIComponent(project.slug ?? project.id)}`,
    side: project.server_side === 'unsupported' ? 'client_only' : project.client_side === 'unsupported' ? 'server_only' : null,
  };
}

function toVersion(version: z.output<typeof Version>, installedHash?: string): CatalogVersion {
  const file = version.files.find((entry) => entry.hashes.sha512 === installedHash) ?? version.files.find((entry) => entry.primary) ?? version.files[0];
  return {
    source: 'modrinth',
    projectId: version.project_id,
    id: version.id,
    number: version.version_number,
    channel: version.version_type,
    publishedAt: Date.parse(version.date_published) || 0,
    side: version.environment && version.environment !== 'unknown' ? version.environment : null,
    file: file ? { name: file.filename, url: file.url, checksum: { sha512: file.hashes.sha512 } } : null,
    needs: version.dependencies
      .filter((entry) => entry.dependency_type === 'required')
      .map((entry) => ({ projectId: entry.project_id ?? null, versionId: entry.version_id ?? null, name: entry.file_name ?? null })),
  };
}
