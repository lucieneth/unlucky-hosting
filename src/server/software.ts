import { z } from 'zod';
import type { InstallableSoftware, JavaVersion } from '../shared/api.ts';
import { CatalogClient, inParallel } from './catalog.ts';
import type { Checksum, Unchecked } from './download.ts';
import { ApiError } from './errors.ts';
import { recommendedJava } from './java.ts';
import { compareVersions } from './versions.ts';

export interface GameVersion {
  mcVersion: string;
  /** False when only a beta is out for it so far. */
  stable: boolean;
}

export interface SoftwareBuild extends GameVersion {
  software: InstallableSoftware;
  /** The version of the loader, or the build number of Paper and Purpur. Plain Minecraft has none. */
  loaderVersion: string | null;
  java: JavaVersion;
  file: { name: string; url: string; check: Checksum | Unchecked };
  /** The file is a program that prepares the server, not the server itself. */
  isInstaller: boolean;
}

/** What one kind of software offers. The Java version is added later. */
type Offer = Pick<SoftwareBuild, 'loaderVersion' | 'stable' | 'file' | 'isInstaller'>;

interface Source {
  /** Versions older than this are not offered. */
  oldest: string;
  versions(): Promise<GameVersion[]>;
  newest(mcVersion: string): Promise<Offer | null>;
}

const RELEASE = /^\d+(?:\.\d+)+$/;
const HASH = (length: number) => z.string().regex(new RegExp(`^[0-9a-f]{${length}}$`, 'i'));
const httpsUrl = z.url({ protocol: /^https$/ });

/** https://piston-meta.mojang.com/mc/game/version_manifest_v2.json */
class Mojang implements Source {
  // Older ones have the Log4Shell hole, through which players could run code on the server. Mojang never replaced those files.
  readonly oldest = '1.18.1';
  private readonly base = 'https://piston-meta.mojang.com';
  private readonly client = new CatalogClient('Mojang', this.base);

  private async releases() {
    const Manifest = z.object({ versions: z.array(z.object({ id: z.string(), type: z.string(), url: httpsUrl })) });
    const manifest = await this.client.get('/mc/game/version_manifest_v2.json', Manifest);
    return (manifest?.versions ?? []).filter(({ id, type }) => type === 'release' && RELEASE.test(id));
  }

  private async details(mcVersion: string) {
    const release = (await this.releases()).find(({ id }) => id === mcVersion);
    if (!release?.url.startsWith(`${this.base}/`)) return null;
    const Details = z.object({
      javaVersion: z.object({ majorVersion: z.number() }).optional(),
      downloads: z.object({ server: z.object({ url: httpsUrl, sha1: HASH(40) }).optional() }),
    });
    return this.client.get(release.url.slice(this.base.length), Details);
  }

  async versions() {
    return (await this.releases()).map(({ id }) => ({ mcVersion: id, stable: true }));
  }

  async newest(mcVersion: string) {
    const server = (await this.details(mcVersion))?.downloads.server;
    if (!server) return null;
    const file = { name: `minecraft_server.${mcVersion}.jar`, url: server.url, check: { sha1: server.sha1 } };
    return { loaderVersion: null, stable: true, file, isInstaller: false };
  }

  async java(mcVersion: string): Promise<JavaVersion | null> {
    return recommendedJava(mcVersion, (await this.details(mcVersion))?.javaVersion?.majorVersion ?? null);
  }
}

/** Asks about every version, because the list itself does not say which ones have a stable build. */
async function withStableBuild(ids: string[], isStable: (mcVersion: string) => Promise<boolean>): Promise<GameVersion[]> {
  const found: GameVersion[] = [];
  await inParallel(ids.filter((id) => RELEASE.test(id)), 8, async (mcVersion) => {
    if (await isStable(mcVersion)) found.push({ mcVersion, stable: true });
  });
  return found;
}

/** https://docs.papermc.io/misc/downloads-service/ */
class Paper implements Source {
  readonly oldest = '1.8.8';
  private readonly client = new CatalogClient('PaperMC', 'https://fill.papermc.io/v3/projects/paper');

  private async stableBuild(mcVersion: string) {
    const File = z.object({ name: z.string(), url: httpsUrl, checksums: z.object({ sha256: HASH(64) }) });
    const Builds = z.array(z.object({ id: z.number(), channel: z.string(), downloads: z.object({ 'server:default': File }) }));
    const builds = await this.client.get(`/versions/${mcVersion}/builds?channel=STABLE`, Builds);
    return builds?.filter(({ channel }) => channel === 'STABLE').sort((a, b) => b.id - a.id)[0] ?? null;
  }

  async versions() {
    const project = await this.client.get('', z.object({ versions: z.record(z.string(), z.array(z.string())) }));
    return withStableBuild(Object.values(project?.versions ?? {}).flat(), async (id) => (await this.stableBuild(id)) !== null);
  }

  async newest(mcVersion: string) {
    const build = await this.stableBuild(mcVersion);
    if (!build) return null;
    const { name, url, checksums } = build.downloads['server:default'];
    return { loaderVersion: String(build.id), stable: true, file: { name, url, check: { sha256: checksums.sha256 } }, isInstaller: false };
  }
}

/** https://api.purpurmc.org */
class Purpur implements Source {
  // The last versions that got the fix for the Log4Shell hole.
  readonly oldest = '1.16.5';
  private readonly base = 'https://api.purpurmc.org/v2/purpur';
  private readonly client = new CatalogClient('Purpur', this.base);

  private async stableBuild(mcVersion: string) {
    const Build = z.object({ build: z.string().regex(/^\d+$/), result: z.string(), md5: HASH(32), metadata: z.object({ type: z.string().optional() }).nullish() });
    const build = await this.client.get(`/${mcVersion}/latest`, Build);
    return build?.result === 'SUCCESS' && build.metadata?.type !== 'experimental' ? build : null;
  }

  async versions() {
    const project = await this.client.get('', z.object({ versions: z.array(z.string()) }));
    return withStableBuild(project?.versions ?? [], async (id) => (await this.stableBuild(id)) !== null);
  }

  async newest(mcVersion: string) {
    const build = await this.stableBuild(mcVersion);
    if (!build) return null;
    const file = { name: `purpur-${mcVersion}-${build.build}.jar`, url: `${this.base}/${mcVersion}/${build.build}/download`, check: { md5: build.md5 } };
    return { loaderVersion: build.build, stable: true, file, isInstaller: false };
  }
}

/** https://github.com/FabricMC/fabric-meta */
class Fabric implements Source {
  readonly oldest = '1.14';
  private readonly base = 'https://meta.fabricmc.net/v2/versions';
  private readonly client = new CatalogClient('Fabric', this.base);

  private async stable(list: 'game' | 'loader' | 'installer') {
    const versions = await this.client.get(`/${list}`, z.array(z.object({ version: z.string(), stable: z.boolean() })));
    return (versions ?? []).filter(({ version, stable }) => stable && RELEASE.test(version)).map(({ version }) => version);
  }

  async versions() {
    return (await this.stable('game')).map((mcVersion) => ({ mcVersion, stable: true }));
  }

  async newest(mcVersion: string) {
    const [games, [loader], [installer]] = await Promise.all([this.stable('game'), this.stable('loader'), this.stable('installer')]);
    if (!games.includes(mcVersion) || !loader || !installer) return null;
    const file = {
      name: `fabric-server-mc.${mcVersion}-loader.${loader}-launcher.${installer}.jar`,
      url: `${this.base}/loader/${mcVersion}/${loader}/${installer}/server/jar`,
      check: { unchecked: true } as const,
    };
    return { loaderVersion: loader, stable: true, file, isInstaller: false };
  }
}

/** Both loaders keep their installers in a Maven repository, with a checksum in a file next to each one. */
async function installerOffer(client: CatalogClient, base: string, filePath: string, loaderVersion: string, stable: boolean): Promise<Offer | null> {
  const sha256 = (await client.text(`${filePath}.sha256`))?.trim();
  if (!sha256 || !HASH(64).safeParse(sha256).success) return null;
  return { loaderVersion, stable, file: { name: filePath.split('/').at(-1)!, url: base + filePath, check: { sha256 } }, isInstaller: true };
}

/** https://docs.neoforged.net/user/docs/server */
class NeoForge implements Source {
  readonly oldest = '1.20.2';
  private readonly base = 'https://maven.neoforged.net/releases/net/neoforged/neoforge';
  private readonly client = new CatalogClient('NeoForge', this.base);

  /** 21.1.268 is for Minecraft 1.21.1, while 26.1.2.130 is for 26.1.2. A zero at the end is left out. */
  private async builds() {
    const xml = (await this.client.text('/maven-metadata.xml')) ?? '';
    return [...xml.matchAll(/<version>((\d+)\.(\d+)\.(\d+)(?:\.\d+)?(-beta)?)<\/version>/g)].flatMap(([, version, a, b, c, beta]) => {
      const parts = version!.split('-')[0]!.split('.').length;
      if (parts !== (Number(a) >= 26 ? 4 : 3)) return [];
      const numbers = parts === 4 ? [a, b, c] : ['1', a, b];
      return { mcVersion: numbers.join('.').replace(/^(\d+\.\d+)\.0$/, '$1'), version: version!, stable: !beta };
    });
  }

  async versions() {
    const versions = new Map<string, boolean>();
    for (const { mcVersion, stable } of await this.builds()) versions.set(mcVersion, stable || (versions.get(mcVersion) ?? false));
    return [...versions].map(([mcVersion, stable]) => ({ mcVersion, stable }));
  }

  async newest(mcVersion: string) {
    const [build] = (await this.builds())
      .filter((build) => build.mcVersion === mcVersion)
      .sort((a, b) => Number(b.stable) - Number(a.stable) || compareVersions(b.version, a.version));
    return build ? installerOffer(this.client, this.base, `/${build.version}/neoforge-${build.version}-installer.jar`, build.version, build.stable) : null;
  }
}

/** https://files.minecraftforge.net */
class Forge implements Source {
  // The addresses of older installers do not follow one pattern.
  readonly oldest = '1.12.2';
  private readonly base = 'https://maven.minecraftforge.net/net/minecraftforge/forge';
  private readonly files = new CatalogClient('Forge', 'https://files.minecraftforge.net/net/minecraftforge/forge');
  private readonly maven = new CatalogClient('Forge', this.base);

  private async promotions() {
    const answer = await this.files.get('/promotions_slim.json', z.object({ promos: z.record(z.string(), z.string()) }));
    const versions = new Map<string, { version: string; stable: boolean }>();
    for (const [name, version] of Object.entries(answer?.promos ?? {})) {
      const [, mcVersion, kind] = /^(\d+(?:\.\d+)+)-(recommended|latest)$/.exec(name) ?? [];
      if (!mcVersion || !RELEASE.test(version)) continue;
      if (kind === 'recommended' || !versions.has(mcVersion)) versions.set(mcVersion, { version, stable: kind === 'recommended' });
    }
    return versions;
  }

  async versions() {
    return [...(await this.promotions())].map(([mcVersion, { stable }]) => ({ mcVersion, stable }));
  }

  async newest(mcVersion: string) {
    const build = (await this.promotions()).get(mcVersion);
    if (!build) return null;
    const name = `${mcVersion}-${build.version}`;
    return installerOffer(this.maven, this.base, `/${name}/forge-${name}-installer.jar`, build.version, build.stable);
  }
}

/** Where server software comes from, which versions exist and what Java they need. */
export class SoftwareSources {
  private readonly mojang = new Mojang();
  private readonly sources: Record<InstallableSoftware, Source> = {
    vanilla: this.mojang,
    paper: new Paper(),
    purpur: new Purpur(),
    fabric: new Fabric(),
    neoforge: new NeoForge(),
    forge: new Forge(),
  };

  /** Newest first. */
  async versions(software: InstallableSoftware): Promise<GameVersion[]> {
    const source = this.sources[software];
    return (await source.versions())
      .filter(({ mcVersion }) => compareVersions(mcVersion, source.oldest) >= 0)
      .sort((a, b) => compareVersions(b.mcVersion, a.mcVersion));
  }

  /** The newest build for one version of Minecraft, a stable one if there is any. */
  async build(software: InstallableSoftware, mcVersion: string): Promise<SoftwareBuild> {
    const source = this.sources[software];
    const offer = compareVersions(mcVersion, source.oldest) >= 0 ? await source.newest(mcVersion) : null;
    if (!offer) throw new ApiError(404, 'no-build', `There is no build of this software for Minecraft ${mcVersion}. Pick another version.`);
    if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*\.jar$/.test(offer.file.name)) throw new ApiError(502, 'download-failed', 'The source offers a file with an unusual name. It was not downloaded.');
    const java = await this.mojang.java(mcVersion);
    if (!java) throw new ApiError(409, 'no-java', `Minecraft ${mcVersion} needs a version of Java that this application does not offer.`);
    return { software, mcVersion, java, ...offer };
  }
}
