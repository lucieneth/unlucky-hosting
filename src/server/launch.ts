import { badRequest } from './errors.ts';

/** How a server starts: a single jar, or the argument file Forge and NeoForge install. */
export type Launch = { kind: 'jar'; jar: string } | { kind: 'args'; argsFile: string };

export const USER_JVM_ARGS = 'user_jvm_args.txt';
const DEFAULT_XMS_MB = 512;
const MEMORY_FLAG = /^-Xm([sx])(\d+)([kKmMgGtT]?)$/;

/** Splits arguments the way a shell would, without ever using one. */
export function splitArgs(text: string): string[] {
  const args: string[] = [];
  let current: string | null = null;
  let quote: string | null = null;
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      current ??= '';
    } else if (/\s/.test(char)) {
      if (current !== null) args.push(current);
      current = null;
    } else {
      current = (current ?? '') + char;
    }
  }
  if (quote) throw badRequest('A quote in the Java arguments is not closed.');
  if (current !== null) args.push(current);
  return args;
}

/** Checks arguments typed by an admin. */
export function parseJvmArgs(text: string): string[] {
  const args = splitArgs(text);
  for (const arg of args) {
    if (/^-Xm[sx]/.test(arg) || /^-XX:(?:Max|Initial)HeapSize/.test(arg)) throw badRequest('Set the memory with the slider, not in the Java arguments.');
    if (!arg.startsWith('-') && !arg.startsWith('@')) throw badRequest(`"${arg}" is not a Java argument. They start with a dash.`);
    if (/^-(?:jar|cp|classpath|-class-path)\b/.test(arg)) throw badRequest(`"${arg}" is set by the application. Remove it.`);
  }
  return args;
}

/** Returns the size in MB, or null for anything that is not a plain -Xms or -Xmx flag. */
export function memoryFlagMb(arg: string, which: 's' | 'x'): number | null {
  const match = MEMORY_FLAG.exec(arg);
  if (!match || match[1] !== which) return null;
  const factor = { '': 1 / 1048576, k: 1 / 1024, m: 1, g: 1024, t: 1048576 }[match[3]!.toLowerCase()]!;
  return Math.round(Number(match[2]) * factor);
}

const isComment = (line: string) => /^\s*(?:#|$)/.test(line);

/** What user_jvm_args.txt says now. Extra arguments are everything except memory and comments. */
export function readUserJvmArgs(content: string): { memoryMb: number | null; extra: string } {
  let memoryMb: number | null = null;
  const extra: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    if (isComment(line)) continue;
    const rest = line
      .trim()
      .split(/\s+/)
      .filter((arg) => {
        if (memoryFlagMb(arg, 's') !== null) return false;
        const max = memoryFlagMb(arg, 'x');
        if (max !== null) memoryMb = max;
        return max === null;
      });
    if (rest.length > 0) extra.push(rest.join(' '));
  }
  return { memoryMb, extra: extra.join('\n') };
}

/** Changes only the -Xms and -Xmx values. All other lines stay exactly as they are. */
export function setUserJvmMemory(content: string, memoryMb: number): string {
  let found = false;
  const lines = content.split('\n').map((line) => {
    if (isComment(line)) return line;
    return line.replace(/(^|\s)(-Xm[sx]\d+[kKmMgGtT]?)(?=\s|$)/g, (all, space: string, flag: string) => {
      const max = memoryFlagMb(flag, 'x');
      if (max !== null) {
        found = true;
        return max === memoryMb ? all : `${space}-Xmx${memoryMb}M`;
      }
      // Java refuses to start when the first size is above the limit.
      return memoryFlagMb(flag, 's')! > memoryMb ? `${space}-Xms${memoryMb}M` : all;
    });
  });
  if (found) return lines.join('\n');
  const text = lines.join('\n');
  return `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}-Xmx${memoryMb}M\n`;
}

/** Replaces the extra arguments and keeps comments and memory. */
export function setUserJvmExtra(content: string, extra: string): string {
  if (splitArgs(readUserJvmArgs(content).extra).join('\n') === splitArgs(extra).join('\n')) return content;
  const kept = content.split(/\r?\n/).flatMap((line) => {
    if (isComment(line)) return [line];
    const memory = line.trim().split(/\s+/).filter((arg) => MEMORY_FLAG.test(arg));
    return memory.length > 0 ? [memory.join(' ')] : [];
  });
  while (kept.at(-1) === '') kept.pop();
  const added = extra.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  return `${[...kept, ...added].join('\n')}\n`;
}

/** The arguments after the java binary, always as a list. */
export function javaArguments(launch: Launch, memoryMb: number, jvmArgs: string): string[] {
  if (launch.kind === 'args') return [`@${USER_JVM_ARGS}`, `@${launch.argsFile}`, 'nogui'];
  return [`-Xms${Math.min(DEFAULT_XMS_MB, memoryMb)}M`, `-Xmx${memoryMb}M`, ...splitArgs(jvmArgs), '-jar', launch.jar, 'nogui'];
}
