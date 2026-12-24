import { createHash } from 'node:crypto';
import { makeZip } from './zip.ts';

const hash = (kind: string, content: Buffer) => createHash(kind).update(content).digest('hex');
const jar = (mainClass: string, files: Record<string, string>) =>
  makeZip([{ name: 'META-INF/MANIFEST.MF', content: `Manifest-Version: 1.0\r\nMain-Class: ${mainClass}\r\n` }, ...Object.entries(files).map(([name, content]) => ({ name, content }))]);

const vanilla = (version: string) => jar('net.minecraft.bundler.Main', { 'version.json': JSON.stringify({ id: version, java_version: 25 }) });
const fabric = (version: string, loader: string) =>
  jar('net.fabricmc.installer.ServerLauncher', { 'install.properties': `fabric-loader-version=${loader}\ngame-version=${version}\n` });
const installer = makeZip([{ name: 'readme.txt', content: 'The fake server plays the installer.' }]);

const MOJANG = 'https://piston-meta.mojang.com';
const FABRIC = 'https://meta.fabricmc.net/v2/versions';
const NEOFORGE = 'https://maven.neoforged.net/releases/net/neoforged/neoforge';

/** What the sites with server software answer. Minecraft 26.66 downloads well and then never starts. */
export const softwareSources = {
  games: ['1.21.1', '26.3', '26.4.1', '26.5', '26.66'],
  loader: '0.20.1',
  neoforge: ['21.1.200', '21.1.233', '21.2.1-beta'],
  /** Every download arrives different from what the source promised. */
  isBroken: false,

  /** Null for addresses that belong to somebody else. */
  answer(url: string): Response | null {
    const file = (content: Buffer) => new Response(new Uint8Array(this.isBroken ? Buffer.from('something else') : content));
    if (url === `${MOJANG}/mc/game/version_manifest_v2.json`) {
      return Response.json({ versions: this.games.map((id) => ({ id, type: 'release', url: `${MOJANG}/v1/${id}.json` })) });
    }
    if (url.startsWith(`${MOJANG}/v1/`)) {
      const id = url.slice(`${MOJANG}/v1/`.length, -'.json'.length);
      return Response.json({ javaVersion: { majorVersion: id.startsWith('1.') ? 21 : 25 }, downloads: { server: { url: `https://piston-data.mojang.com/${id}`, sha1: hash('sha1', vanilla(id)) } } });
    }
    if (url.startsWith('https://piston-data.mojang.com/')) return file(vanilla(url.split('/').at(-1)!));
    if (url === `${FABRIC}/game`) return Response.json(this.games.map((version) => ({ version, stable: true })));
    if (url === `${FABRIC}/loader`) return Response.json([{ version: this.loader, stable: true }]);
    if (url === `${FABRIC}/installer`) return Response.json([{ version: '2.0.1', stable: true }]);
    if (url.startsWith(`${FABRIC}/loader/`)) {
      const [version, loader] = url.slice(`${FABRIC}/loader/`.length).split('/');
      return file(fabric(version!, loader!));
    }
    if (url === `${NEOFORGE}/maven-metadata.xml`) return new Response(this.neoforge.map((version) => `<version>${version}</version>`).join('\n'));
    if (url.startsWith(NEOFORGE)) return url.endsWith('.sha256') ? new Response(hash('sha256', installer)) : file(installer);
    return null;
  },
};
