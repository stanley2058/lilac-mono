/** What JSON null becomes in a script. */
export const CJSON_NULL = Symbol("cjson.null");

export type LuaFunction = (...values: readonly LuaValue[]) => readonly LuaValue[];
export type LuaValue =
  | undefined
  | boolean
  | number
  | string
  | LuaTable
  | LuaFunction
  | typeof CJSON_NULL;

export class LuaTable {
  readonly #list: LuaValue[] = [];
  readonly #rest = new Map<LuaValue, LuaValue>();

  static list(values: readonly LuaValue[]): LuaTable {
    const table = new LuaTable();
    for (const [index, value] of values.entries()) table.set(index + 1, value);
    return table;
  }

  static record(values: Readonly<Record<string, LuaValue>>): LuaTable {
    const table = new LuaTable();
    for (const [key, value] of Object.entries(values)) table.set(key, value);
    return table;
  }

  get length(): number {
    return this.#list.length;
  }

  get list(): readonly LuaValue[] {
    return this.#list;
  }

  get(key: LuaValue): LuaValue {
    if (typeof key === "number" && key >= 1 && key <= this.#list.length) return this.#list[key - 1];
    return this.#rest.get(key);
  }

  set(key: LuaValue, value: LuaValue): void {
    if (key === undefined) throw new LuaError("table index is nil");
    if (typeof key !== "number" || key < 1 || key > this.#list.length + 1) {
      if (value === undefined) this.#rest.delete(key);
      else this.#rest.set(key, value);
      return;
    }
    if (value === undefined) {
      // What follows the hole is no longer part of the list.
      for (const [offset, moved] of this.#list
        .splice(key - 1)
        .slice(1)
        .entries()) {
        this.#rest.set(key + 1 + offset, moved);
      }
      return;
    }
    this.#list[key - 1] = value;
    this.#rest.delete(key);
    for (let next = this.#list.length + 1; this.#rest.has(next); next += 1) {
      this.#list.push(this.#rest.get(next));
      this.#rest.delete(next);
    }
  }
}

/** An error that a script raises, and that its pcall can catch. */
export class LuaError extends Error {}

/** The script uses a part of the language that the simulation does not have. */
export class LuaUnsupported extends Error {
  constructor(what: string) {
    super(`The simulated Lua does not implement ${what}`);
  }
}

export function luaType(value: LuaValue): string {
  if (value === undefined) return "nil";
  if (value === CJSON_NULL) return "userdata";
  if (value instanceof LuaTable) return "table";
  return typeof value;
}

export function truthy(value: LuaValue): boolean {
  return value !== undefined && value !== false;
}

export function luaNumber(value: LuaValue): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

/** Lua prints a number with "%.14g". */
export function luaText(value: number): string {
  if (Number.isInteger(value) && Math.abs(value) < 1e14) return String(value);
  if (Math.abs(value) >= 1e14) throw new LuaUnsupported(`the text of the number ${value}`);
  return String(Number(value.toPrecision(14)));
}

const PATTERN_CLASSES: Readonly<Record<string, string>> = { d: "\\d", a: "[A-Za-z]", s: "\\s" };

/** Translates the patterns that have the same meaning in a regular expression. */
function patternOf(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]!;
    if (character === "%") {
      index += 1;
      const escaped = pattern[index] ?? "";
      if (/\w/u.test(escaped) && !(escaped in PATTERN_CLASSES)) {
        throw new LuaUnsupported(`the pattern ${pattern}`);
      }
      source += PATTERN_CLASSES[escaped] ?? `\\${escaped}`;
      continue;
    }
    if (character === "[") {
      const end = pattern.indexOf("]", index + 1);
      const set = pattern.slice(index, end + 1);
      if (end < 0 || /[%\\]/u.test(set)) throw new LuaUnsupported(`the pattern ${pattern}`);
      source += set;
      index = end;
      continue;
    }
    if (/[-()\\{}|]/u.test(character)) throw new LuaUnsupported(`the pattern ${pattern}`);
    source += character;
  }
  return new RegExp(source, "s");
}

function text(value: LuaValue): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return luaText(value);
  throw new LuaError(`bad argument: string expected, got ${luaType(value)}`);
}

/** Lua counts bytes. A position is the same in both encodings only for ASCII. */
function ascii(value: LuaValue): string {
  const string = text(value);
  if (/[^\0-\x7f]/u.test(string)) throw new LuaUnsupported("a position in a string beyond ASCII");
  return string;
}

function decodeJson(value: unknown): LuaValue {
  if (value === null) return CJSON_NULL;
  if (Array.isArray(value)) return LuaTable.list(value.map(decodeJson));
  if (typeof value !== "object") return value as string | number | boolean;
  return LuaTable.record(
    Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decodeJson(item)])),
  );
}

function table(value: LuaValue): LuaTable {
  if (value instanceof LuaTable) return value;
  throw new LuaError(`bad argument: table expected, got ${luaType(value)}`);
}

export const LUA_LIBRARY: Readonly<Record<string, LuaValue>> = {
  tonumber: (value) => [luaNumber(value)],
  tostring: (value) => {
    if (typeof value === "string") return [value];
    if (typeof value === "number") return [luaText(value)];
    if (value === undefined || typeof value === "boolean") return [String(value ?? "nil")];
    throw new LuaUnsupported(`tostring of a ${luaType(value)}`);
  },
  type: (value) => [luaType(value)],
  unpack: (values, from = 1) => table(values).list.slice(Number(from) - 1),
  pcall: (work, ...values) => {
    if (typeof work !== "function") return [false, "attempt to call a value that is no function"];
    try {
      return [true, ...work(...values)];
    } catch (error) {
      if (error instanceof LuaError) return [false, error.message];
      throw error;
    }
  },
  string: LuaTable.record({
    len: (value) => [Buffer.byteLength(text(value))],
    sub: (value, from, to = -1) => {
      const string = ascii(value);
      const start = Number(from) < 0 ? string.length + Number(from) : Number(from) - 1;
      const end = Number(to) < 0 ? string.length + Number(to) + 1 : Number(to);
      return [string.slice(Math.max(0, start), Math.max(0, end))];
    },
    match: (value, pattern) => [patternOf(text(pattern)).exec(text(value))?.[0]],
    find: (value, pattern, from = 1, plain) => {
      const string = ascii(value);
      if (from !== 1) throw new LuaUnsupported("string.find from a later position");
      const wanted = text(pattern);
      if (truthy(plain)) {
        const at = string.indexOf(wanted);
        return at < 0 ? [undefined] : [at + 1, at + wanted.length];
      }
      const found = patternOf(wanted).exec(string);
      return found ? [found.index + 1, found.index + found[0].length] : [undefined];
    },
  }),
  table: LuaTable.record({
    insert: (values, value, ...rest) => {
      if (rest.length > 0) throw new LuaUnsupported("table.insert at a position");
      const target = table(values);
      target.set(target.length + 1, value);
      return [];
    },
  }),
  math: LuaTable.record({ floor: (value) => [Math.floor(Number(luaNumber(value)))] }),
  cjson: LuaTable.record({
    decode: (value) => {
      try {
        return [decodeJson(JSON.parse(text(value)))];
      } catch (error) {
        if (error instanceof SyntaxError)
          throw new LuaError("Expected value but found invalid token");
        throw error;
      }
    },
  }),
};
