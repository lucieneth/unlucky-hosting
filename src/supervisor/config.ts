import { createHash } from 'node:crypto';
import path from 'node:path';

export interface PortRange {
  min: number;
  max: number;
}

export interface AppConfig {
  dataDir: string;
  serversDir: string;
  backupsDir: string;
  /** Git checkout that updates are built from. */
  appDir: string;
  /** The branch updates come from. */
  branch: string;
  host: string;
  port: number;
  mcPorts: PortRange;
  timeZone: string;
  socketPath: string;
  /** Runs from the Docker image, which brings its own version of the application. */
  isImage: boolean;
  /** Addresses of reverse proxies that may say who the visitor is, separated by commas. */
  trustProxy: string | null;
}

export function parsePortRange(value: string): PortRange {
  const match = /^\s*(\d{1,5})\s*(?:-\s*(\d{1,5}))?\s*$/.exec(value);
  if (!match) throw new Error(`MC_PORT_RANGE must look like 25565-25587, got "${value}".`);
  const min = Number(match[1]);
  const max = Number(match[2] ?? match[1]);
  if (min < 1 || max > 65535 || min > max) {
    throw new Error(`MC_PORT_RANGE must be between 1 and 65535 with the lower port first, got "${value}".`);
  }
  return { min, max };
}

function socketPathFor(dataDir: string): string {
  if (process.platform !== 'win32') return path.join(dataDir, 'run', 'supervisor.sock');
  const suffix = createHash('sha256').update(dataDir.toLowerCase()).digest('hex').slice(0, 16);
  return `\\\\.\\pipe\\unlucky-hosting-${suffix}`;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  // In the container the folders are fixed mounts. Elsewhere everything stays inside the project.
  const inContainer = process.platform === 'linux' && env.UH_DEV !== '1';
  const base = inContainer ? '/' : path.resolve('.dev');
  const dataDir = path.resolve(env.DATA_DIR ?? path.join(base, 'data'));
  return {
    dataDir,
    serversDir: path.resolve(env.SERVERS_DIR ?? path.join(base, 'servers')),
    backupsDir: path.resolve(env.BACKUPS_DIR ?? path.join(base, 'backups')),
    appDir: path.resolve(env.APP_DIR ?? (inContainer ? '/app' : '.')),
    branch: env.BRANCH ?? 'main',
    host: env.HOST ?? '0.0.0.0',
    port: Number(env.PORT ?? 30253),
    mcPorts: parsePortRange(env.MC_PORT_RANGE ?? '25565-25587'),
    timeZone: env.TZ && env.TZ !== '' ? env.TZ : 'Europe/Prague',
    socketPath: env.SUPERVISOR_SOCKET ?? socketPathFor(dataDir),
    isImage: env.UH_IMAGE === '1',
    trustProxy: env.TRUST_PROXY?.trim() || null,
  };
}
