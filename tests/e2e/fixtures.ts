import { test as base, expect } from '@playwright/test';
import { fork } from 'node:child_process';
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { FAKE_SERVER, freePort, reservePorts, tempDir, writeServerFolder } from '../helpers.ts';

const root = path.resolve(import.meta.dirname, '../..');
const TOOLS = path.join(root, '.dev', `test-tools-${process.platform}`);

export interface RunningApp {
  url: string;
  setupCode: string;
  serversDir: string;
  firstPort: number;
  folder(id: string, properties?: Record<string, string>): void;
}

/** The whole application in its real processes: the supervisor, the web and stand-ins for Minecraft. */
async function startApp(): Promise<{ app: RunningApp; stop: () => Promise<void> }> {
  const temp = tempDir();
  const [data, servers, backups] = ['data', 'servers', 'backups'].map((name) => path.join(temp.dir, name)) as [string, string, string];
  for (const dir of [data, servers, backups]) mkdirSync(dir);
  if (existsSync(TOOLS)) cpSync(TOOLS, path.join(data, 'tools'), { recursive: true });
  const port = await freePort();
  const firstPort = await reservePorts();
  const child = fork(path.join(root, 'src/supervisor/main.ts'), {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      ...process.env,
      ...{ UH_DEV: '1', UH_FAKE_JAVA: FAKE_SERVER, DATA_DIR: data, SERVERS_DIR: servers, BACKUPS_DIR: backups },
      ...{ HOST: '127.0.0.1', PORT: String(port), MC_PORT_RANGE: `${firstPort}-${firstPort + 9}`, TZ: 'Europe/Prague' },
    },
  });
  let output = '';
  const setupCode = await new Promise<string>((resolve, reject) => {
    const read = (chunk: Buffer) => {
      output += chunk.toString();
      const code = /^\[web\] +([A-Z0-9]{5}-[A-Z0-9]{5})/m.exec(output)?.[1];
      if (code) resolve(code);
    };
    child.stdout!.on('data', read);
    child.stderr!.on('data', read);
    child.on('exit', () => reject(new Error(`The application ended:\n${output}`)));
    setTimeout(() => reject(new Error(`The application did not start:\n${output}`)), 20_000).unref();
  });
  return {
    app: {
      url: `http://127.0.0.1:${port}`,
      setupCode,
      serversDir: servers,
      firstPort,
      folder: (id, properties = {}) => {
        writeServerFolder(path.join(servers, id), { port: firstPort, properties });
      },
    },
    stop: async () => {
      const ended = new Promise((resolve) => child.once('exit', resolve));
      child.send({ type: 'shutdown' });
      await ended;
      temp.remove();
    },
  };
}

export const test = base.extend<object, { app: RunningApp }>({
  app: [
    async ({}, use) => {
      const { app, stop } = await startApp();
      await use(app);
      await stop();
    },
    { scope: 'worker' },
  ],
  baseURL: async ({ app }, use) => use(app.url),
});

export { expect };
