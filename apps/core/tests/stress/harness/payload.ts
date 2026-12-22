/**
 * Text made of numbered records that each carry a hash of their body, so a receiver can say which
 * records are missing, repeated, out of order, or altered. Text between records is not checked.
 */
export type Payload = { readonly text: string; readonly records: number };

export type Shape = keyof typeof SHAPES;

const LETTERS = "abcdefghijklmnopqrstuvwxyz";
const CJK = "天地玄黃宇宙洪荒日月盈昃辰宿列張寒來暑往秋收冬藏";
const EMOJI = ["👩‍👩‍👧‍👦", "🏳️‍🌈", "é", "👍🏽", "🇹🇼", "ñ", "🧑‍💻"];

type Random = () => number;

function seeded(seed: number): Random {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pick(random: Random, from: ArrayLike<string>, count: number): string {
  let text = "";
  for (let index = 0; index < count; index++) text += from[Math.floor(random() * from.length)];
  return text;
}

/** The value of a credential that tools have to hide. */
export const SECRET = "c3RyZXNzLWhhcm5lc3Mtc2VjcmV0";

/** `body` must not contain `]` or a newline. `between` returns what follows record `index`. */
const SHAPES = {
  lines: { body: (random: Random) => pick(random, LETTERS, 40), between: () => "\n" },
  paragraphs: {
    body: (random: Random) => pick(random, LETTERS, 40),
    between: (index: number) => (index % 8 === 7 ? "\n\n" : "\n"),
  },
  "long-paragraphs": {
    body: (random: Random) => pick(random, LETTERS, 40),
    between: (index: number) => (index % 128 === 127 ? "\n\n" : "\n"),
  },
  "one-line": { body: (random: Random) => pick(random, LETTERS, 40), between: () => " " },
  cjk: {
    body: (random: Random) => pick(random, CJK, 30),
    between: (index: number) => (index % 8 === 7 ? "\n\n" : "\n"),
  },
  emoji: {
    body: (random: Random) => pick(random, EMOJI, 8),
    between: (index: number) => (index % 8 === 7 ? "\n\n" : "\n"),
  },
  markup: {
    body: (random: Random) =>
      `<b a="${pick(random, LETTERS, 6)}">&amp;\\n\`${pick(random, `<>"'&\\`, 12)}`,
    between: (index: number) => (index % 8 === 7 ? "\n\n" : "\n"),
  },
  fences: {
    body: (random: Random) => pick(random, LETTERS, 40),
    between: (index: number) => (index % 8 === 7 ? "\n```\n\n```ts\n" : "\n"),
  },
  headers: {
    body: (random: Random) => pick(random, LETTERS, 40),
    between: (index: number) => (index % 8 === 7 ? `\nauthorization: Bearer ${SECRET}\n` : "\n"),
  },
  /** One line without a space, as minified files are. */
  compact: {
    body: (random: Random) => pick(random, LETTERS, 40),
    between: (index: number) => (index % 1024 === 1023 ? `,access_token=${SECRET}&` : ","),
  },
} as const;

function hash(index: number, body: string): string {
  return Bun.hash.xxHash32(`${index}:${body}`).toString(16).padStart(8, "0");
}

export function payload(shape: Shape, bytes: number, seed = 1): Payload {
  const random = seeded(seed);
  const { body: makeBody, between } = SHAPES[shape];
  const gap = shape === "compact" ? "_" : " ";
  const pieces: string[] = [];
  let size = 0;
  let index = 0;
  while (size < bytes) {
    const body = makeBody(random);
    const piece = `[r${String(index).padStart(7, "0")}${gap}${hash(index, body)}${gap}${body}]${between(index)}`;
    pieces.push(piece);
    size += Buffer.byteLength(piece);
    index += 1;
  }
  return { text: pieces.join("").trimEnd(), records: index };
}

export type Damage = {
  readonly verdict: "LOSS" | "CORRUPT" | "REPEAT";
  readonly detail: string;
};

function ranges(indexes: readonly number[]): string {
  const parts: string[] = [];
  for (let at = 0; at < indexes.length;) {
    let end = at;
    while (indexes[end + 1] === indexes[end]! + 1) end += 1;
    parts.push(end === at ? `${indexes[at]}` : `${indexes[at]}-${indexes[end]}`);
    at = end + 1;
  }
  return parts.length > 5 ? `${parts.slice(0, 5).join(", ")} and more` : parts.join(", ");
}

export function verify(sent: Payload, received: string): Damage[] {
  const seen = new Uint32Array(sent.records);
  const altered: number[] = [];
  let reordered = 0;
  let previous = -1;
  for (const [, digits, digest, body] of received.matchAll(
    /\[r(\d{7})[ _]([0-9a-f]{8})[ _]([^\]]*)\]/gu,
  )) {
    const index = Number(digits);
    if (index >= sent.records || hash(index, body!) !== digest) {
      altered.push(index);
      continue;
    }
    seen[index]! += 1;
    if (index < previous) reordered += 1;
    previous = index;
  }
  const missing: number[] = [];
  const repeated: number[] = [];
  for (const [index, count] of seen.entries()) {
    if (count === 0) missing.push(index);
    if (count > 1) repeated.push(index);
  }
  const damage: Damage[] = [];
  const of = `of ${sent.records} records`;
  if (missing.length)
    damage.push({ verdict: "LOSS", detail: `missing ${missing.length} ${of}: ${ranges(missing)}` });
  if (repeated.length)
    damage.push({
      verdict: "REPEAT",
      detail: `repeated ${repeated.length} ${of}: ${ranges(repeated)}`,
    });
  if (altered.length)
    damage.push({
      verdict: "CORRUPT",
      detail: `altered ${altered.length} ${of}: ${ranges(altered)}`,
    });
  if (reordered && !repeated.length)
    damage.push({ verdict: "CORRUPT", detail: `${reordered} ${of} arrived out of order` });
  return damage;
}
