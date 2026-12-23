import { spawn } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { AppConfig } from '../supervisor/config.ts';
import { releasesDir } from '../supervisor/releases.ts';
import type { Db } from './db.ts';

/** How a web process says that it needs a newer supervisor than the one that is running. */
export const EXIT_OLD_SUPERVISOR = 3;

export interface TrialOptions {
  /** The folder of the version to try. */
  dir: string;
  config: AppConfig;
  db: Db;
  /** The name of the database inside the data folder. */
  dbFile: string;
  timeoutMs: number;
}

/**
 * Runs a freshly built web process next to the current one, on its own port and with a copy of the
 * database. It must answer the health check and serve the page. In a trial it touches no server.
 */
export async function tryRelease({ dir, config, db, dbFile, timeoutMs }: TrialOptions): Promise<'works' | 'needs-restart'> {
  const data = path.join(releasesDir(config.dataDir), '.trial');
  rmSync(data, { recursive: true, force: true });
  mkdirSync(data, { recursive: true });
  try {
    await db.backup(path.join(data, dbFile));
    return await runTrial(dir, data, config, timeoutMs);
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function runTrial(dir: string, data: string, config: AppConfig, timeoutMs: number): Promise<'works' | 'needs-restart'> {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(dir, 'dist', 'server', 'main.js')], {
    env: { ...process.env, UH_TRIAL: '1', DATA_DIR: data, SUPERVISOR_SOCKET: config.socketPath, HOST: '127.0.0.1', PORT: String(port) },
    // The channel ends the trial when this process goes away.
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });
  let output = '';
  let ended: { code: number | null } | null = null;
  for (const stream of [child.stdout!, child.stderr!]) {
    stream.setEncoding('utf8').on('data', (text: string) => (output = (output + text).slice(-4000)));
  }
  const closed = new Promise<void>((resolve) => {
    child.on('error', (error) => {
      output += error.message;
      ended ??= { code: null };
      resolve();
    });
    child.on('close', (code) => {
      ended = { code };
      resolve();
    });
  });
  const hasEnded = () => ended as { code: number | null } | null;
  let problem: string | null = null;
  try {
    for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; ) {
      const result = hasEnded();
      if (result?.code === EXIT_OLD_SUPERVISOR) return 'needs-restart';
      if (result) throw new Error(`The new version ended with code ${result.code}.\n${output.trim()}`);
      problem = (await problemWith(port, '/api/v1/health', 'application/json')) ?? (await problemWith(port, '/', 'text/html'));
      if (!problem) return 'works';
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`The new version did not answer in time: ${problem}.\n${output.trim()}`);
  } finally {
    if (!hasEnded()) {
      if (child.connected) child.send({ type: 'shutdown' });
      const kill = setTimeout(() => child.kill('SIGKILL'), 6000);
      await closed;
      clearTimeout(kill);
    }
  }
}

/** Asks the way a browser does: pages are only served to those who want HTML. */
async function problemWith(port: number, url: string, accept: string): Promise<string | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${url}`, { headers: { accept }, signal: AbortSignal.timeout(5000), redirect: 'error' });
    await response.arrayBuffer();
    if (response.status !== 200) return `${url} answered ${response.status}`;
    return response.headers.get('content-type')?.startsWith(accept) ? null : `${url} did not answer with ${accept}`;
  } catch (error) {
    return `${url}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}
