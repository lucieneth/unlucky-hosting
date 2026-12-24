/** False for snapshots like 25w14a, which have no place among the numbered versions. */
export const isComparable = (version: string) => /^\d+\.\d+/.test(version);

/** Compares the numbers in 1.21.4, 26.1 or 47.4.10. What follows them, like -beta, is ignored. */
export function compareVersions(a: string, b: string): number {
  const [left, right] = [a, b].map((version) => (/^\d+(?:\.\d+)*/.exec(version)?.[0] ?? '').split('.').map(Number)) as [number[], number[]];
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}
