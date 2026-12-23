import { readFileSync } from 'node:fs';

/** package.json sits two folders above this file, both in the source tree and in a built release. */
const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };

export const APP_VERSION = manifest.version;

/** Sources of server software ask programs to say who they are. */
export const USER_AGENT = `lucieneth/unlucky-hosting/${APP_VERSION}`;
