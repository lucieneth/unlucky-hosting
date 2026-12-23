import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { JavaVersion, Software } from '../shared/api.ts';
import { readTextIfExists } from './fs-utils.ts';
import { manifestValue, readJar } from './jar.ts';
import { recommendedJava } from './java.ts';
import { memoryFlagMb, readUserJvmArgs, USER_JVM_ARGS, type Launch } from './launch.ts';
import { searchLogs } from './logs.ts';
import { parseProperties, readProperties } from './properties.ts';

const DEFAULT_MEMORY_MB = 4096;
const VERSION = String.raw`\d+\.\d+(?:\.\d+)?(?:-(?:pre|rc|snapshot)-?\d+)?|\d{2}w\d{2}[a-z]`;

export interface FolderInfo {
  software: Software;
  mcVersion: string | null;
  loaderVersion: string | null;
  /** Null when it is not certain which jar starts the server. */
  launch: Launch | null;
  jars: string[];
  requiredJava: number | null;
  java: JavaVersion;
  memoryMb: number;
  memorySource: 'file' | 'default';
  jvmArgs: string;
  port: number | null;
  eulaAccepted: boolean;
  warnings: string[];
}

interface JarInfo {
  jar: string;
  software: Software;
  mcVersion: string | null;
  loaderVersion: string | null;
  requiredJava: number | null;
}

const JAR_FILES = [
  'META-INF/MANIFEST.MF',
  'META-INF/versions.list',
  'META-INF/patches.list',
  'version.json',
  'install.properties',
  'patch.properties',
];

function minecraftJson(content: string | undefined): { id: string | null; java: number | null } {
  try {
    const json = JSON.parse(content ?? '{}') as { id?: unknown; java_version?: unknown };
    return { id: typeof json.id === 'string' ? json.id : null, java: typeof json.java_version === 'number' ? json.java_version : null };
  } catch {
    return { id: null, java: null };
  }
}

/** Looks inside a jar. Names of files can be anything, so they are never used. */
export async function inspectJar(serverDir: string, jar: string): Promise<JarInfo | null> {
  const files = await readJar(path.join(serverDir, jar), JAR_FILES);
  if (!files) return null;
  const manifest = files.get('META-INF/MANIFEST.MF');
  const mainClass = manifestValue(manifest, 'Main-Class') ?? '';
  const { id, java } = minecraftJson(files.get('version.json'));
  const info = { jar, mcVersion: id, loaderVersion: null, requiredJava: java };

  if (mainClass.startsWith('net.fabricmc.installer.')) {
    const install = parseProperties(files.get('install.properties') ?? '');
    const mcVersion = install['game-version'] ?? null;
    return { ...info, software: 'fabric', mcVersion, loaderVersion: install['fabric-loader-version'] ?? null };
  }
  if (mainClass.startsWith('net.fabricmc.loader.')) {
    const loader = /fabric-loader-([^/\s]+)\.jar/.exec(manifestValue(manifest, 'Class-Path') ?? '');
    const launcher = parseProperties((await readTextIfExists(path.join(serverDir, 'fabric-server-launcher.properties'))) ?? '');
    const game = await readJar(path.join(serverDir, launcher.serverJar ?? 'server.jar'), ['version.json']);
    const vanilla = minecraftJson(game?.get('version.json'));
    return { jar, software: 'fabric', mcVersion: vanilla.id, loaderVersion: loader?.[1] ?? null, requiredJava: vanilla.java };
  }
  if (/paperclip/i.test(mainClass)) {
    const lists = `${files.get('META-INF/versions.list') ?? ''}\n${files.get('META-INF/patches.list') ?? ''}`;
    const history = (await readTextIfExists(path.join(serverDir, 'version_history.json'))) ?? '';
    const old = parseProperties(files.get('patch.properties') ?? '');
    const isPurpur = /purpur/i.test(lists) || (lists.trim() === '' && /purpur/i.test(history));
    return { ...info, software: isPurpur ? 'purpur' : 'paper', mcVersion: id ?? old.version ?? null };
  }
  if (/^net\.minecraftforge\.|^cpw\.mods\.fml\./.test(mainClass)) {
    const version = new RegExp(`(${VERSION})-(\\d+(?:\\.\\d+)+)`).exec(`${jar} ${manifestValue(manifest, 'Class-Path') ?? ''}`);
    return { ...info, software: 'forge', mcVersion: version?.[1] ?? null, loaderVersion: version?.[2] ?? null };
  }
  if (/^net\.minecraft\.(?:bundler\.Main|server\.)/.test(mainClass)) return { ...info, software: 'vanilla' };
  return null;
}

interface ArgsInfo {
  software: Software;
  mcVersion: string | null;
  loaderVersion: string;
  argsFile: string;
}

const ARGS_FOLDERS: { software: Software; dir: string }[] = [
  { software: 'neoforge', dir: 'libraries/net/neoforged/neoforge' },
  { software: 'neoforge', dir: 'libraries/net/neoforged/forge' },
  { software: 'forge', dir: 'libraries/net/minecraftforge/forge' },
];

const byVersion = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });

/** NeoForge and Forge since 1.17 start from an argument file next to their libraries. */
async function findArgsFile(serverDir: string, scripts: string): Promise<ArgsInfo | null> {
  const found: ArgsInfo[] = [];
  for (const { software, dir } of ARGS_FOLDERS) {
    for (const version of (await readdir(path.join(serverDir, dir)).catch(() => [])).sort(byVersion)) {
      const argsFile = `${dir}/${version}/unix_args.txt`;
      const content = await readTextIfExists(path.join(serverDir, argsFile));
      if (content === null) continue;
      const combined = new RegExp(`^(${VERSION})-(.+)$`).exec(version);
      const mcVersion = /--fml\.mcVersion\s+(\S+)/.exec(content)?.[1] ?? combined?.[1] ?? null;
      found.push({ software, argsFile, mcVersion, loaderVersion: combined?.[2] ?? version });
    }
  }
  // After an upgrade the old libraries stay behind. The start script names the current ones.
  return found.find(({ argsFile }) => scripts.includes(argsFile)) ?? found.at(-1) ?? null;
}

interface ScriptInfo {
  jar: string | null;
  memoryMb: number | null;
  jvmArgs: string[];
}

/** Takes memory and arguments from a start script. Anything with variables in it is skipped. */
export function parseStartScript(content: string): ScriptInfo | null {
  for (const line of content.split(/\r?\n/)) {
    if (/^\s*(?:#|::|rem\b)/i.test(line)) continue;
    const match = /(?:^|[\s"'/\\])java(?:w|\.exe)?["']?\s+(.*?)\s*-jar\s+["']?([^"'\s]+\.jar)/i.exec(line);
    if (!match) continue;
    let memoryMb: number | null = null;
    const jvmArgs: string[] = [];
    for (const arg of match[1]!.split(/\s+/)) {
      if (!arg.startsWith('-') || /[$%"'`;|&]/.test(arg) || memoryFlagMb(arg, 's') !== null) continue;
      const max = memoryFlagMb(arg, 'x');
      if (max !== null) memoryMb = max;
      else jvmArgs.push(arg);
    }
    return { jar: match[2]!.replace(/^\.[\\/]/, ''), memoryMb, jvmArgs };
  }
  return null;
}

interface LogInfo {
  mcVersion: string;
  loaderVersion: string | null;
}

/** The MOTD is never used, because people write anything there. */
function versionFromLog(content: string): LogInfo | null {
  const version = new RegExp(`Starting minecraft server version (${VERSION})`).exec(content);
  const fabric = new RegExp(`Loading Minecraft (${VERSION}) with Fabric Loader (\\S+)`).exec(content);
  const mcVersion = version?.[1] ?? fabric?.[1];
  return mcVersion ? { mcVersion, loaderVersion: fabric?.[2] ?? null } : null;
}

/** Works out how to run a server from its files. Nothing in the folder is changed. */
export async function detectFolder(serverDir: string): Promise<FolderInfo> {
  const names = await readdir(serverDir, { withFileTypes: true });
  const files = names.filter((entry) => entry.isFile()).map((entry) => entry.name);
  const warnings: string[] = [];

  const scriptNames = files.filter((name) => /\.(?:sh|bat|cmd|command)$/i.test(name)).sort();
  const scripts = await Promise.all(scriptNames.map(async (name) => (await readTextIfExists(path.join(serverDir, name))) ?? ''));
  const script = scripts.map(parseStartScript).find((info) => info !== null) ?? null;
  const log = await searchLogs(serverDir, 5, versionFromLog);
  const properties = await readProperties(serverDir);

  let software: Software = 'unknown';
  let mcVersion: string | null = null;
  let loaderVersion: string | null = null;
  let requiredJava: number | null = null;
  let launch: Launch | null = null;
  let jars: string[] = [];
  let memoryMb = script?.memoryMb ?? null;
  let jvmArgs = script?.jvmArgs.join(' ') ?? '';

  const args = await findArgsFile(serverDir, scripts.join('\n'));
  if (args) {
    ({ software, mcVersion, loaderVersion } = args);
    launch = { kind: 'args', argsFile: args.argsFile };
    const user = readUserJvmArgs((await readTextIfExists(path.join(serverDir, USER_JVM_ARGS))) ?? '');
    memoryMb = user.memoryMb ?? memoryMb;
    jvmArgs = user.extra;
  } else {
    const inspected: JarInfo[] = [];
    for (const name of files.filter((file) => file.toLowerCase().endsWith('.jar')).sort()) {
      const info = await inspectJar(serverDir, name);
      if (info) inspected.push(info);
    }
    // Next to a loader there is usually the plain server jar that the loader starts by itself.
    const loaders = inspected.filter((info) => info.software !== 'vanilla');
    const candidates = loaders.length > 0 ? loaders : inspected;
    jars = candidates.map((info) => info.jar);
    const matching = candidates.filter((info) => log !== null && info.mcVersion === log.mcVersion);
    const chosen =
      candidates.find((info) => info.jar === script?.jar) ??
      (candidates.length === 1 ? candidates[0] : matching.length === 1 ? matching[0] : undefined);
    if (chosen) {
      ({ software, mcVersion, loaderVersion, requiredJava } = chosen);
      launch = { kind: 'jar', jar: chosen.jar };
    } else if (candidates.length > 1) {
      warnings.push('There are several server files in the folder. Pick the one that starts the server.');
    } else {
      jars = files.filter((file) => file.toLowerCase().endsWith('.jar')).sort();
      warnings.push(
        jars.length > 0
          ? 'The server software was not recognized. Pick the file that starts the server.'
          : 'There is no server file in this folder.',
      );
    }
  }

  if (mcVersion && log && log.mcVersion !== mcVersion) {
    warnings.push(`The server file is for Minecraft ${mcVersion}, but the last start in the log was ${log.mcVersion}. Check that the world belongs to this version.`);
  }
  mcVersion ??= log?.mcVersion ?? null;
  loaderVersion ??= log?.loaderVersion ?? null;
  if (mcVersion === null) warnings.push('The Minecraft version was not found. Fill it in.');
  if (properties['server-ip']) {
    warnings.push(`"server-ip" is set to ${properties['server-ip']}. Inside a container it usually has to be empty, otherwise the server does not start.`);
  }
  const port = Number(properties['server-port']);
  return {
    software,
    mcVersion,
    loaderVersion,
    launch,
    jars,
    requiredJava,
    java: recommendedJava(mcVersion, requiredJava) ?? 21,
    memoryMb: memoryMb ?? DEFAULT_MEMORY_MB,
    memorySource: memoryMb === null ? 'default' : 'file',
    jvmArgs,
    port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : null,
    eulaAccepted: await eulaAccepted(serverDir),
    warnings,
  };
}

export async function eulaAccepted(serverDir: string): Promise<boolean> {
  const content = await readTextIfExists(path.join(serverDir, 'eula.txt'));
  return content !== null && parseProperties(content).eula?.trim().toLowerCase() === 'true';
}

export async function isServerFolder(serverDir: string): Promise<boolean> {
  return stat(serverDir).then(
    (info) => info.isDirectory(),
    () => false,
  );
}
