import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { LaunchSpec } from '../src/supervisor/protocol.ts';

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
