/** Recommended Java arguments. An idle server gives memory it does not use back to the system. */

export const COMPACT_HEADERS = '-XX:+UseCompactObjectHeaders';
export const COMPACT_HEADERS_JAVA = 25;

const UNLOCK = '-XX:+UnlockExperimentalVMOptions';
/** Everything that picks or tunes the garbage collector, or takes all the memory at the start. */
const REPLACED = [
  /^-XX:[+-]Use\w*GC$/,
  /^-XX:[+-]?(?:G1|Z[A-Z]|Shenandoah|CMS|Parallel(?:GC|Ref)|Conc|GCTime|MaxGC|MinHeapFree|MaxHeapFree|AdaptiveSize)/,
  /^-XX:(?:InitiatingHeapOccupancyPercent|SurvivorRatio|MaxTenuringThreshold|NewRatio|NewSize|MaxNewSize|TargetSurvivorRatio)=/,
  /^-XX:[+-](?:AlwaysPreTouch|DisableExplicitGC|PerfDisableSharedMem|ExplicitGCInvokesConcurrent)$/,
  /^-Xmn/,
  /^-D(?:using\.aikars\.flags|aikars\.new\.flags)=/,
];

/** Splits the text and keeps quotes as they are, so that it can be put together again. */
const split = (text: string): string[] => text.match(/(?:[^\s"']|"[^"]*"|'[^']*'|["'])+/g) ?? [];
const join = (args: string[], like: string) => args.join(like.includes('\n') ? '\n' : ' ');

export function recommendedArgs(current: string, java: number): string {
  let kept = split(current).filter((arg) => !REPLACED.some((pattern) => pattern.test(arg)));
  // Other experimental options would not start without it.
  if (!kept.some((arg) => arg.startsWith('-XX:') && arg !== UNLOCK && arg !== COMPACT_HEADERS)) kept = kept.filter((arg) => arg !== UNLOCK);
  // Java 8 does not know the interval and would refuse to start.
  return join(['-XX:+UseG1GC', ...(java >= 12 ? ['-XX:G1PeriodicGCInterval=300000'] : []), ...kept], current);
}

export function hasCompactHeaders(args: string): boolean {
  return split(args).includes(COMPACT_HEADERS);
}

export function withCompactHeaders(args: string, on: boolean): string {
  const others = split(args).filter((arg) => arg !== COMPACT_HEADERS);
  return join(on ? [...others, COMPACT_HEADERS] : others, args);
}

/** What a change of arguments adds, removes and leaves, for the preview. */
export function compareArgs(before: string, after: string): { arg: string; change: 'removed' | 'added' | 'same' }[] {
  const [old, next] = [split(before), split(after)];
  return [
    ...old.filter((arg) => !next.includes(arg)).map((arg) => ({ arg, change: 'removed' as const })),
    ...next.map((arg) => ({ arg, change: old.includes(arg) ? ('same' as const) : ('added' as const) })),
  ];
}
