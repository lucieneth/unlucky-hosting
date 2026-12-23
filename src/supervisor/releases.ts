import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** The version of this application that was last confirmed and should run. */
export interface CurrentRelease {
  sha: string;
  previous: string | null;
}

const SHA = /^[0-9a-f]{7,64}$/;

export function releasesDir(dataDir: string): string {
  return path.join(dataDir, 'releases');
}

export function releaseDir(dataDir: string, sha: string): string {
  if (!SHA.test(sha)) throw new Error('Invalid release name.');
  return path.join(releasesDir(dataDir), sha);
}

/** The file holds the version and the one before it, one per line, so the start script can read it. */
export function readCurrentRelease(dataDir: string): CurrentRelease | null {
  let content: string;
  try {
    content = readFileSync(path.join(dataDir, 'current-release'), 'utf8');
  } catch {
    return null;
  }
  const [sha, previous] = content.split('\n').map((line) => line.trim());
  if (!sha || !SHA.test(sha)) return null;
  return { sha, previous: previous && SHA.test(previous) ? previous : null };
}

export function writeCurrentRelease(dataDir: string, release: CurrentRelease): void {
  const file = path.join(dataDir, 'current-release');
  writeFileSync(`${file}.tmp`, `${release.sha}\n${release.previous ?? ''}\n`);
  renameSync(`${file}.tmp`, file);
}

/** The release a module runs from, or null when running from a plain checkout. */
export function runningRelease(dataDir: string, moduleDir: string): string | null {
  const relative = path.relative(releasesDir(dataDir), moduleDir);
  const [sha] = relative.split(path.sep);
  return sha && SHA.test(sha) ? sha : null;
}
