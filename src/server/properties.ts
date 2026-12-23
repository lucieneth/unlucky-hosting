import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from './fs-utils.ts';

/**
 * server.properties is a Java properties file. Comments, order and unknown keys stay as they are,
 * only the lines of changed keys are rewritten.
 */

function unescape(text: string): string {
  return text.replace(/\\(u([0-9a-fA-F]{4})|.)/gs, (_all, char: string, hex?: string) => {
    if (hex) return String.fromCharCode(parseInt(hex, 16));
    return { t: '\t', n: '\n', r: '\r', f: '\f' }[char] ?? char;
  });
}

/** Everything outside ASCII is written as \uXXXX, which old and new Minecraft versions both read. */
function escape(text: string, isKey: boolean): string {
  let result = '';
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    const code = text.charCodeAt(index);
    if (char === '\\') result += '\\\\';
    else if (char === '\n') result += '\\n';
    else if (char === '\r') result += '\\r';
    else if (char === '\t') result += '\\t';
    else if (char === ' ' && (isKey || index === 0)) result += '\\ ';
    else if (isKey && '=:#!'.includes(char)) result += `\\${char}`;
    else if (code < 0x20 || code > 0x7e) result += `\\u${code.toString(16).padStart(4, '0')}`;
    else result += char;
  }
  return result;
}

interface Line {
  raw: string;
  key: string | null;
  value: string;
}

function parseLines(content: string): Line[] {
  const physical = content.split(/\r\n|\n|\r/);
  if (physical.at(-1) === '') physical.pop();
  const lines: Line[] = [];
  for (let index = 0; index < physical.length; index++) {
    let raw = physical[index]!;
    if (/^\s*(?:[#!]|$)/.test(raw)) {
      lines.push({ raw, key: null, value: '' });
      continue;
    }
    let logical = raw.trimStart();
    // An odd number of backslashes at the end continues on the next line.
    while (/(?:^|[^\\])(?:\\\\)*\\$/.test(logical) && index + 1 < physical.length) {
      index++;
      raw += `\n${physical[index]}`;
      logical = logical.slice(0, -1) + physical[index]!.trimStart();
    }
    const match = /^((?:\\.|[^\\=:\s])*)(?:\s*[=:]\s*|\s+|$)(.*)$/s.exec(logical)!;
    lines.push({ raw, key: unescape(match[1]!), value: unescape(match[2]!) });
  }
  return lines;
}

export function parseProperties(content: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const { key, value } of parseLines(content)) if (key !== null) values[key] = value;
  return values;
}

export function updateProperties(content: string, changes: Record<string, string>): string {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const left = new Map(Object.entries(changes));
  const result = parseLines(content).map(({ raw, key, value }) => {
    if (key === null || !(key in changes)) return raw;
    left.delete(key);
    return changes[key] === value ? raw : `${escape(key, true)}=${escape(changes[key]!, false)}`;
  });
  for (const [key, value] of left) result.push(`${escape(key, true)}=${escape(value, false)}`);
  return result.length === 0 ? '' : result.join(eol).replace(/\r?\n/g, eol) + eol;
}

const fileFor = (serverDir: string) => path.join(serverDir, 'server.properties');

async function readContent(serverDir: string): Promise<string> {
  let bytes: Buffer;
  try {
    bytes = await readFile(fileFor(serverDir));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // Minecraft before 1.20 wrote the file in Latin-1.
    return bytes.toString('latin1');
  }
}

export async function readProperties(serverDir: string): Promise<Record<string, string>> {
  return parseProperties(await readContent(serverDir));
}

/** Writes only when something really changes. */
export async function writeProperties(serverDir: string, changes: Record<string, string>): Promise<void> {
  const before = await readContent(serverDir);
  const after = updateProperties(before, changes);
  if (after !== before) await writeFileAtomic(fileFor(serverDir), after);
}
