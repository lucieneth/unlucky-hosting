import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { Health } from '../shared/api.ts';
import type { AppConfig } from '../supervisor/config.ts';
import type { HostMemory } from '../supervisor/memory.ts';
import { PROTOCOL_VERSION } from '../supervisor/protocol.ts';
import { runningRelease } from '../supervisor/releases.ts';
import { Accounts } from './accounts.ts';
import { Audit } from './audit.ts';
import { Backups } from './backups.ts';
import { KeyValue, openDb } from './db.ts';
import { Dns } from './dns.ts';
import { notFound } from './errors.ts';
import { removeFileStaging } from './file-jobs.ts';
import { Hangar } from './hangar.ts';
import { Api, toApiError } from './http.ts';
import { Importer } from './importer.ts';
import { ImageUpdates } from './image-updates.ts';
import { Installer } from './installer.ts';
import { JavaManager } from './java.ts';
import { Jobs } from './jobs.ts';
import { Modrinth } from './modrinth.ts';
import { Mods } from './mods.ts';
import { NewServers } from './new-server.ts';
import { createOpenApi } from './openapi.ts';
import { PlayerLists } from './players.ts';
import { Ports } from './ports.ts';
import { Restic } from './restic.ts';
import { Restores } from './restore.ts';
import { accountRoutes } from './routes/accounts.ts';
import { backupRoutes } from './routes/backups.ts';
import { dnsRoutes } from './routes/dns.ts';
import { fileRoutes } from './routes/files.ts';
import { modRoutes } from './routes/mods.ts';
import { serverRoutes } from './routes/servers.ts';
import { updateRoutes } from './routes/updates.ts';
import { Scheduler } from './scheduler.ts';
import { SettingsEditor } from './server-settings.ts';
import { Servers } from './servers.ts';
import type { Services } from './services.ts';
import { Sleep } from './sleep.ts';
import { SoftwareSources } from './software.ts';
import { ServerStore } from './store.ts';
import { SupervisorClient } from './supervisor-client.ts';
import { Updater } from './updates.ts';
import { APP_VERSION } from './version.ts';
import { LiveUpdates } from './ws.ts';

const JSON_LIMIT_BYTES = 8 * 1024 * 1024;
const WS_LIMIT_BYTES = 64 * 1024;
export const DB_FILE = 'db.sqlite';

const HEADERS = {
  'content-security-policy':
    "default-src 'self'; img-src 'self' data: blob: https://cdn.modrinth.com https://hangarcdn.papermc.io; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; " +
    "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
};

export interface AppOptions {
  log?: (message: string) => void;
  /** Tests and development run this script instead of Java. */
  fakeServer?: string | null;
  hostMemory?: () => HostMemory;
  /** The clock of the schedules. */
  now?: () => number;
  /** How often running servers are asked who is online. */
  pingMs?: number;
  /** The version this process runs from. */
  release?: string | null;
  /** Only proves that this version starts, next to the one that is running. Touches no server. */
  trial?: boolean;
}

export interface App {
  fastify: FastifyInstance;
  services: Services;
  api: Api;
  /** Connects to the supervisor and finishes what a restart cut off. */
  prepare(): Promise<void>;
  /** Prepares, starts listening and runs schedules. */
  start(): Promise<void>;
  close(): Promise<void>;
}

/** Built files are next to the server in a release, and in dist while developing. */
function webDir(): string {
  const here = fileURLToPath(import.meta.url);
  return path.resolve(path.dirname(here), here.endsWith('.ts') ? '../../dist/web' : '../web');
}

export function createServices(config: AppConfig, options: AppOptions = {}): Services {
  const log = options.log ?? ((message: string) => console.log(message));
  mkdirSync(config.dataDir, { recursive: true });
  const db = openDb(path.join(config.dataDir, DB_FILE));
  const accounts = new Accounts(db);
  const jobs = new Jobs(db, log);
  const store = new ServerStore(db, config.serversDir);
  const java = new JavaManager(config.dataDir, options.fakeServer ?? null);
  const supervisor = new SupervisorClient(config.socketPath);
  const servers = new Servers({ store, supervisor, jobs, java, accounts, log, ...pick(options, 'hostMemory', 'now', 'pingMs') });
  const ports = new Ports(store, config.mcPorts, () => servers.running(), (port) => sleep.serverAt(port));
  servers.usePorts(ports);
  const kv = new KeyValue(db);
  const audit = new Audit(db);
  const restic = new Restic(config.dataDir, config.backupsDir);
  const backups = new Backups({ db, kv, jobs, store, servers, restic, dataDir: config.dataDir, dbFile: DB_FILE, backupsDir: config.backupsDir, log });
  const restores = new Restores({ store, servers, jobs, backups, restic, supervisor, log });
  const mods = new Mods({
    db,
    store,
    servers,
    jobs,
    catalogs: { modrinth: new Modrinth(), hangar: new Hangar() },
    undoDir: path.join(config.dataDir, 'mod-undo'),
    log,
  });
  const scheduler = new Scheduler({ db, store, servers, backups, mods, jobs, audit, timeZone: config.timeZone, log, ...pick(options, 'now') });
  const sleep = new Sleep({ store, servers, supervisor, jobs, scheduler, audit, log, ...pick(options, 'now') });
  servers.useKeeper(sleep);
  const dns = new Dns({ db, kv, store, servers, audit, log, ...pick(options, 'now') });
  const sources = new SoftwareSources();
  const installer = new Installer(java);
  const release = options.release === undefined ? runningRelease(config.dataDir, path.dirname(fileURLToPath(import.meta.url))) : options.release;
  return {
    config,
    log,
    db,
    kv,
    accounts,
    audit,
    jobs,
    java,
    store,
    ports,
    servers,
    players: new PlayerLists(servers, (id) => store.dir(id)),
    settings: new SettingsEditor(store, servers, ports),
    importer: new Importer(store, servers, ports, scheduler),
    sources,
    newServers: new NewServers({ db, store, servers, ports, scheduler, supervisor, jobs, sources, installer, log }),
    restic,
    backups,
    restores,
    mods,
    scheduler,
    sleep,
    dns,
    supervisor,
    updater: config.isImage ? new ImageUpdates(kv, log) : new Updater({ config, running: release, db, dbFile: DB_FILE, kv, jobs, supervisor, log }),
  };
}

/** Only the options that were given, because an explicit undefined is not the same as leaving one out. */
function pick<K extends keyof AppOptions>(options: AppOptions, ...keys: K[]): { [Key in K]?: NonNullable<AppOptions[Key]> } {
  return Object.fromEntries(keys.filter((key) => options[key] !== undefined).map((key) => [key, options[key]])) as never;
}

export async function createApp(config: AppConfig, options: AppOptions = {}): Promise<App> {
  const services = createServices(config, options);
  const { log } = services;
  const fastify = Fastify({ bodyLimit: JSON_LIMIT_BYTES, forceCloseConnections: true, trustProxy: config.trustProxy ?? false, routerOptions: { maxParamLength: 300 } });

  fastify.addHook('onRequest', async (_request, reply) => {
    reply.headers(HEADERS);
  });
  fastify.setErrorHandler((error, _request, reply) => {
    const { status, code, message, details } = toApiError(error, log);
    return sendError(reply, status, { code, message, ...(details === undefined ? {} : { details }) });
  });
  // Uploads are passed on as a stream. The route limits their size.
  fastify.addContentTypeParser('application/octet-stream', { bodyLimit: Number.MAX_SAFE_INTEGER }, (_request, payload, done) => done(null, payload));

  await fastify.register(cookie);
  await fastify.register(websocket, { options: { maxPayload: WS_LIMIT_BYTES } });

  const api = new Api(fastify, services.accounts);
  api.route({ method: 'GET', path: '/health', access: 'public', summary: 'Whether the application is running', response: Health }, () => ({
    status: 'ok' as const,
    version: APP_VERSION,
    protocol: PROTOCOL_VERSION,
  }));
  accountRoutes(api, services);
  serverRoutes(api, services);
  fileRoutes(api, services);
  modRoutes(api, services);
  backupRoutes(api, services);
  dnsRoutes(api, services);
  updateRoutes(api, services);
  api.file({ path: '/openapi.json', access: 'user', summary: 'This description of the API' }, (ctx) =>
    ctx.reply.type('application/json').send(JSON.stringify(createOpenApi(api.routes, APP_VERSION))),
  );
  const live = new LiveUpdates(services);
  live.register(fastify);
  await registerWeb(fastify);

  const prepare = async () => {
    await services.supervisor.connectWithRetry();
    if (options.trial) return;
    const interrupted = services.jobs.takeInterrupted();
    await services.restores.cleanUp(interrupted);
    await services.mods.cleanUp(interrupted);
    await services.newServers.cleanUp(interrupted);
    await removeFileStaging(services.store.serversDir);
  };
  let closing: Promise<void> | null = null;
  return {
    fastify,
    services,
    api,
    prepare,
    async start() {
      await prepare();
      await fastify.listen({ host: config.host, port: config.port });
      if (options.trial) return;
      services.sleep.start();
      services.scheduler.start();
      services.dns.start();
    },
    close() {
      closing ??= (async () => {
        live.close();
        services.scheduler.close();
        await services.sleep.close();
        await services.dns.close();
        services.restic.close();
        services.servers.close();
        await fastify.close();
        services.supervisor.close();
        services.jobs.close(null);
        services.db.close();
      })();
      return closing;
    },
  };
}

function sendError(reply: FastifyReply, status: number, error: { code: string; message: string; details?: unknown }): FastifyReply {
  return reply.code(status).header('cache-control', 'no-store').type('application/json').send(JSON.stringify({ error }));
}

async function registerWeb(fastify: FastifyInstance): Promise<void> {
  const root = webDir();
  const built = existsSync(path.join(root, 'index.html'));
  if (built) {
    await fastify.register(fastifyStatic, {
      root,
      index: false,
      wildcard: false,
      setHeaders: (response, file) => {
        const isHashed = file.includes(`${path.sep}assets${path.sep}`);
        response.header('cache-control', isHashed ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
  }
  // Addresses of pages exist only in the browser, so all of them get the same file.
  // An address can end like a file (/servers/smp-1.21), so the browser's wish for a page decides.
  fastify.setNotFoundHandler((request, reply) => {
    const isPage = request.method === 'GET' && !request.url.startsWith('/api/') && request.headers.accept?.includes('text/html');
    if (built && isPage) return reply.header('cache-control', 'no-cache').sendFile('index.html');
    const { status, code, message } = notFound();
    return sendError(reply, status, { code, message });
  });
}

