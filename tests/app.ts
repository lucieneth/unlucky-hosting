import { cpSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { InjectOptions } from 'fastify';
import { createApp, type App } from '../src/server/app.ts';
import type { Grant } from '../src/shared/api.ts';
import { loadConfig, type AppConfig } from '../src/supervisor/config.ts';
import type { HostMemory } from '../src/supervisor/memory.ts';
import { Supervisor } from '../src/supervisor/supervisor.ts';
import { FAKE_SERVER, reservePorts, tempDir, waitFor, writeServerFolder, type FakeServerOptions } from './helpers.ts';

/** Downloaded once and checked by the application itself. */
const RESTIC_CACHE = path.resolve(import.meta.dirname, `../.dev/test-tools-${process.platform}`);

export const PASSWORD = 'correct horse battery';

export interface Answer<T = any> {
  status: number;
  body: T;
  headers: Record<string, unknown>;
  raw: Buffer;
}

export type Caller = <T = any>(method: string, url: string, body?: unknown, options?: InjectOptions) => Promise<Answer<T>>;

export interface TestApp {
  app: App;
  config: AppConfig;
  supervisor: Supervisor;
  memory: HostMemory;
  logs: string[];
  firstPort: number;
  /** Moves the clock of the schedules forward. */
  clockOffset: number;
  /** How many times the application asked to be replaced by a new version. */
  webRestarts: number;
  /** Not signed in. */
  guest: Caller;
  /** Signed in as the first admin. */
  admin: Caller;
  /** Creates an account through an invite link and signs it in. */
  person(name: string, grants: Grant[], isAdmin?: boolean): Promise<Caller & { id: number; token: string }>;
  folder(id: string, options?: Partial<FakeServerOptions>): string;
  importServer(id: string, options?: Partial<FakeServerOptions>, body?: Record<string, unknown>): Promise<string>;
  state(id: string, wanted: string): Promise<unknown>;
  /** Waits until a job ends and returns it. */
  job(jobId: string): Promise<{ status: string; message: string | null; error: string | null }>;
  /** Makes the backup tool available without downloading it every time. */
  useRestic(): Promise<void>;
  console(id: string): Promise<string>;
  restartWeb(): Promise<void>;
  /** After the test closed the application itself. */
  startWeb(): Promise<void>;
  close(): Promise<void>;
}

export const tokenOf = (answer: Answer) => /uh_session=([^;]+)/.exec(String(answer.headers['set-cookie']))![1]!;

/** The whole application in one process, with the fake server in place of Java. */
export async function startTestApp(options: { appDir?: string; release?: string; sleep?: boolean; trustProxy?: string } = {}): Promise<TestApp> {
  const temp = tempDir();
  const firstPort = await reservePorts();
  const config = loadConfig({
    UH_DEV: '1',
    DATA_DIR: path.join(temp.dir, 'data'),
    SERVERS_DIR: path.join(temp.dir, 'servers'),
    BACKUPS_DIR: path.join(temp.dir, 'backups'),
    MC_PORT_RANGE: `${firstPort}-${firstPort + 9}`,
    HOST: '127.0.0.1',
    PORT: '0',
    TZ: 'Europe/Prague',
    ...(options.trustProxy ? { TRUST_PROXY: options.trustProxy } : {}),
    ...(options.appDir ? { APP_DIR: options.appDir } : {}),
  });
  for (const dir of [config.dataDir, config.serversDir, config.backupsDir]) mkdirSync(dir, { recursive: true });
  const logs: string[] = [];
  const log = (message: string) => void logs.push(message);
  const memory: HostMemory = { totalMb: 32_768, availableMb: 16_384 };
  const supervisor = new Supervisor({ config, release: null, restartWeb: () => void test.webRestarts++, log, options: { restartDelayMs: 30 } });
  await supervisor.listen();

  const test = { config, supervisor, memory, logs, firstPort, clockOffset: 0, webRestarts: 0 } as TestApp;
  const start = async () => {
    const app = await createApp(config, { log, fakeServer: FAKE_SERVER, hostMemory: () => memory, now: () => Date.now() + test.clockOffset, release: options.release ?? null, ...(options.sleep ? { pingMs: 100 } : {}) });
    await app.prepare();
    if (options.sleep) app.services.sleep.start();
    await app.fastify.ready();
    return app;
  };
  test.app = await start();

  const caller =
    (token: string | null): Caller =>
    async (method, url, body, options = {}) => {
      const isFile = Buffer.isBuffer(body);
      const response = await test.app.fastify.inject({
        method: method as 'GET',
        url: `/api/v1${url}`,
        ...(body === undefined ? {} : { payload: isFile ? body : JSON.stringify(body) }),
        ...options,
        headers: {
          host: 'hosting.test',
          origin: 'http://hosting.test',
          ...(body === undefined ? {} : { 'content-type': isFile ? 'application/octet-stream' : 'application/json' }),
          ...(token ? { cookie: `uh_session=${token}` } : {}),
          ...options.headers,
        },
      });
      const isJson = String(response.headers['content-type']).startsWith('application/json');
      return { status: response.statusCode, body: (isJson ? response.json() : response.body) as any, headers: response.headers, raw: response.rawPayload };
    };

  test.guest = caller(null);
  const code = test.app.services.accounts.createSetupCode();
  test.admin = caller(tokenOf(await test.guest('POST', '/setup', { code, name: 'Owner', password: PASSWORD })));

  test.person = async (name, grants, isAdmin = false) => {
    const invite = await test.admin('POST', '/users', { name, isAdmin, grants });
    if (invite.status !== 200) throw new Error(JSON.stringify(invite.body));
    const token = tokenOf(await test.guest('POST', '/invites/accept', { token: invite.body.token, password: PASSWORD }));
    return Object.assign(caller(token), { id: invite.body.user.id as number, token });
  };

  test.folder = (id, options = {}) => {
    const dir = path.join(config.serversDir, id);
    writeServerFolder(dir, { port: firstPort, ...options });
    return dir;
  };
  test.importServer = async (id, options = {}, body = {}) => {
    if (!existsSync(path.join(config.serversDir, id))) test.folder(id, options);
    const detected = await test.admin('GET', `/import/${id}`);
    if (detected.status !== 200) throw new Error(JSON.stringify(detected.body));
    const { java, memoryMb, jvmArgs, jar, port, mcVersion } = detected.body;
    const answer = await test.admin('POST', '/import', {
      ...{ folder: id, name: id, mcVersion, java, memoryMb, jvmArgs, jar, port, playerAddress: '', acceptEula: false },
      ...body,
    });
    if (answer.status !== 200) throw new Error(JSON.stringify(answer.body));
    return id;
  };
  test.state = (id, wanted) =>
    waitFor(async () => (await test.admin('GET', `/servers/${id}`)).body.state === wanted, `${id} to be ${wanted}`);
  test.job = async (jobId) => {
    const find = () => test.app.services.db.prepare('SELECT status, message, error FROM jobs WHERE id = ?').get(jobId) as any;
    await waitFor(() => find()?.status !== 'running', `job ${jobId} to end`, 60_000);
    return find();
  };
  test.useRestic = async () => {
    const tools = path.join(config.dataDir, 'tools');
    if (existsSync(RESTIC_CACHE)) cpSync(RESTIC_CACHE, tools, { recursive: true });
    else {
      await test.app.services.restic.ensure(() => undefined);
      cpSync(tools, RESTIC_CACHE, { recursive: true });
    }
  };
  test.console = async (id) => (await test.app.services.supervisor.consoleLines(id)).map((line) => line.text).join('\n');
  test.startWeb = async () => {
    test.app = await start();
  };
  test.restartWeb = async () => {
    await test.app.close();
    await test.startWeb();
  };
  test.close = async () => {
    await test.app.close();
    await supervisor.shutdown(3000);
    await supervisor.close();
    temp.remove();
  };
  return test;
}
