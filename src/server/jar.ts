import { buffer } from 'node:stream/consumers';
import yauzl from 'yauzl';

const MAX_ENTRY_BYTES = 4 * 1024 * 1024;

/** Reads a few small files from a jar. Returns null when the file is not a readable jar. */
export async function readJar(file: string, names: string[]): Promise<Map<string, string> | null> {
  const wanted = new Set(names);
  const found = new Map<string, string>();
  try {
    const zip = await yauzl.openPromise(file, { autoClose: false });
    try {
      for await (const entry of zip.eachEntry()) {
        if (!wanted.has(entry.fileName) || entry.uncompressedSize > MAX_ENTRY_BYTES) continue;
        found.set(entry.fileName, (await buffer(await zip.openReadStreamPromise(entry))).toString('utf8'));
        if (found.size === wanted.size) break;
      }
    } finally {
      zip.close();
    }
    return found;
  } catch {
    return null;
  }
}

/** Manifest lines are cut at 72 bytes and continue on the next line after one space. */
export function manifestValue(manifest: string | undefined, key: string): string | null {
  if (!manifest) return null;
  const line = manifest
    .replace(/\r\n?/g, '\n')
    .replace(/\n /g, '')
    .split('\n')
    .find((entry) => entry.toLowerCase().startsWith(`${key.toLowerCase()}:`));
  return line ? line.slice(key.length + 1).trim() : null;
}
