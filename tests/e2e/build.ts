import path from 'node:path';
import { build } from 'vite';

/** The tests open the built web, the same one that people get. */
export default async function buildWeb(): Promise<void> {
  await build({ root: path.resolve(import.meta.dirname, '../..'), logLevel: 'warn' });
}
