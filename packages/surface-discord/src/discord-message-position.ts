export function compareSnowflakes(a: string, b: string): number {
  if (!/^\d+$/u.test(a) || !/^\d+$/u.test(b)) return a.localeCompare(b);
  const left = BigInt(a);
  const right = BigInt(b);
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export function compareMessagePosition(
  a: { ts: number; messageId: string },
  b: { ts: number; messageId: string },
): number {
  if (a.ts !== b.ts) return a.ts - b.ts;
  return compareSnowflakes(a.messageId, b.messageId);
}
