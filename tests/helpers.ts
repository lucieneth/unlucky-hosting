import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { LaunchSpec } from '../src/supervisor/protocol.ts';
import { makeZip } from './zip.ts';

export const FAKE_SERVER = path.resolve('tests/fake-server/server.ts');

export function tempDir(name = 'uh'): { dir: string; remove: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) };
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '0.0.0.0', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

const listens = (port: number, host: string) =>
  new Promise<net.Server | null>((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(null));
    server.listen(port, host, () => resolve(server));
  });

/**
 * The first of ten free ports in a row that no other test uses, not even one in another process.
 * A guard on the last port of the block holds it until this process ends.
 */
export async function reservePorts(): Promise<number> {
  // Windows reserves some ranges from 27 860 up.
  for (let attempt = 0; attempt < 200; attempt++) {
    const first = 20_000 + Math.floor(Math.random() * 390) * 20;
    const guard = await listens(first + 19, '127.0.0.1');
    if (!guard) continue;
    guard.unref();
    const probes = await Promise.all(Array.from({ length: 10 }, (_, index) => listens(first + index, '0.0.0.0')));
    await Promise.all(probes.map((probe) => probe && new Promise((resolve) => probe.close(resolve))));
    if (probes.every(Boolean)) return first;
    guard.close();
  }
  throw new Error('No ten free ports in a row for a test.');
}

export interface FakeServerOptions {
  port: number;
  behaviour?: Record<string, unknown>;
  properties?: Record<string, string>;
}

/** Fills a folder so it looks like a Fabric server that has run before. */
export function writeFakeServer(dir: string, options: FakeServerOptions): void {
  mkdirSync(dir, { recursive: true });
  const properties = { 'server-port': String(options.port), 'level-name': 'world', motd: 'A test server', ...options.properties };
  writeFileSync(
    path.join(dir, 'server.properties'),
    `#Minecraft server properties\n${Object.entries(properties)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n')}\n`,
  );
  writeFileSync(path.join(dir, 'eula.txt'), 'eula=true');
  writeFileSync(path.join(dir, 'fake-server.json'), JSON.stringify(options.behaviour ?? {}));
}

export function fakeSpec(dir: string): LaunchSpec {
  return { command: process.execPath, args: [FAKE_SERVER, '-Xmx512M', '-jar', 'server.jar', 'nogui'], cwd: dir, memoryMb: 1 };
}

export async function waitFor<T>(check: () => T | Promise<T>, message = 'condition', timeoutMs = 15_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${message}.${lastError ? ` Last error: ${String(lastError)}` : ''}`);
}

/** A folder like the one of a real server: the files of the fake server and a jar that can be recognized. */
export function writeServerFolder(dir: string, options: FakeServerOptions): void {
  writeFakeServer(dir, options);
  const versionInfo = JSON.stringify({ id: '26.4.1', name: '26.4.1', java_version: 25, world_version: 4700 });
  const jar = makeZip([
    { name: 'META-INF/MANIFEST.MF', content: 'Manifest-Version: 1.0\r\nMain-Class: net.minecraft.bundler.Main\r\n' },
    { name: 'version.json', content: versionInfo },
  ]);
  writeFileSync(path.join(dir, 'server.jar'), jar);
}
