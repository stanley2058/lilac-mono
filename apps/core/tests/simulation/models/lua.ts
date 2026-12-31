import {
  LUA_LIBRARY,
  LuaError,
  LuaTable,
  LuaUnsupported,
  luaNumber,
  luaText,
  luaType,
  truthy,
  type LuaFunction,
  type LuaValue,
} from "./lua-values";

type Frame = {
  readonly slots: LuaValue[];
  readonly parent: Frame | undefined;
  readonly globals: Map<string, LuaValue>;
};
type Expression = {
  readonly one: (frame: Frame) => LuaValue;
  /** Set where Lua passes on every value of a call. */
  readonly all?: (frame: Frame) => readonly LuaValue[];
  readonly assign?: (frame: Frame, value: LuaValue) => void;
};
type Returned = { readonly values: readonly LuaValue[] };
const BREAK = Symbol("break");
type Outcome = undefined | typeof BREAK | Returned;
type Statement = (frame: Frame) => Outcome;

const TOKENS =
  /\s+|--[^\n]*|(?<string>"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(?<number>\d+(?:\.\d+)?)|(?<name>[A-Za-z_]\w*)|(?<symbol>\.\.\.?|==|~=|<=|>=|[-+*/%^#<>=(){}[\];:,.])/uy;
const KEYWORDS = new Set(
  "and break do else elseif end false for function if in local nil not or repeat return then true until while".split(
    " ",
  ),
);
const ESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r" };

type Token = {
  readonly kind: "string" | "number" | "name" | "symbol" | "end";
  readonly text: string;
};

function tokens(source: string): Token[] {
  const found: Token[] = [];
  TOKENS.lastIndex = 0;
  while (TOKENS.lastIndex < source.length) {
    const at = TOKENS.lastIndex;
    const match = TOKENS.exec(source);
    if (!match) throw new LuaUnsupported(`the text ${source.slice(at, at + 20)}`);
    const { string, number, name, symbol } = match.groups!;
    if (string !== undefined) {
      const text = string.slice(1, -1).replace(/\\(.)/gsu, (_, code: string) => {
        if (/\d/u.test(code)) throw new LuaUnsupported("numeric escapes");
        return ESCAPES[code] ?? code;
      });
      found.push({ kind: "string", text });
    } else if (number !== undefined) found.push({ kind: "number", text: number });
    else if (name !== undefined)
      found.push({ kind: KEYWORDS.has(name) ? "symbol" : "name", text: name });
    else if (symbol !== undefined) found.push({ kind: "symbol", text: symbol });
  }
  return found;
}

/** The variables of one function. A block hides the names of the blocks around it. */
class Scope {
  readonly blocks: Map<string, number>[] = [new Map()];
  size = 0;
  loops = 0;

  constructor(readonly parent: Scope | undefined) {}

  declare(name: string): number {
    this.blocks.at(-1)!.set(name, this.size);
    this.size += 1;
    return this.size - 1;
  }

  find(name: string): number | undefined {
    return this.blocks.findLast((block) => block.has(name))?.get(name);
  }
}

function arithmetic(value: LuaValue): number {
  const number = luaNumber(value);
  if (number !== undefined) return number;
  throw new LuaError(`attempt to perform arithmetic on a ${luaType(value)} value`);
}

function less(left: LuaValue, right: LuaValue): boolean {
  if (typeof left === "number" && typeof right === "number") return left < right;
  if (typeof left === "string" && typeof right === "string") {
    return Buffer.compare(Buffer.from(left), Buffer.from(right)) < 0;
  }
  throw new LuaError(`attempt to compare ${luaType(left)} with ${luaType(right)}`);
}

function concatenated(value: LuaValue): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return luaText(value);
  throw new LuaError(`attempt to concatenate a ${luaType(value)} value`);
}

type Operator = {
  readonly level: number;
  readonly rightAssociative?: boolean;
  readonly apply: (left: LuaValue, right: LuaValue) => LuaValue;
};
const OPERATORS: Readonly<Record<string, Operator>> = {
  "<": { level: 3, apply: less },
  ">": { level: 3, apply: (left, right) => less(right, left) },
  "<=": { level: 3, apply: (left, right) => !less(right, left) },
  ">=": { level: 3, apply: (left, right) => !less(left, right) },
  "==": { level: 3, apply: (left, right) => left === right },
  "~=": { level: 3, apply: (left, right) => left !== right },
  "..": {
    level: 4,
    rightAssociative: true,
    apply: (left, right) => concatenated(left) + concatenated(right),
  },
  "+": { level: 5, apply: (left, right) => arithmetic(left) + arithmetic(right) },
  "-": { level: 5, apply: (left, right) => arithmetic(left) - arithmetic(right) },
  "*": { level: 6, apply: (left, right) => arithmetic(left) * arithmetic(right) },
  "/": { level: 6, apply: (left, right) => arithmetic(left) / arithmetic(right) },
  "%": {
    level: 6,
    apply(left, right) {
      const divisor = arithmetic(right);
      return arithmetic(left) - Math.floor(arithmetic(left) / divisor) * divisor;
    },
  },
};
const UNARY_LEVEL = 7;

const UNARY: Readonly<Record<string, (value: LuaValue) => LuaValue>> = {
  not: (value) => !truthy(value),
  "-": (value) => -arithmetic(value),
  "#": (value) => {
    if (value instanceof LuaTable) return value.length;
    if (typeof value === "string") return Buffer.byteLength(value);
    throw new LuaError(`attempt to get length of a ${luaType(value)} value`);
  },
};

function indexed(target: LuaValue, key: LuaValue): LuaValue {
  if (target instanceof LuaTable) return target.get(key);
  throw new LuaError(`attempt to index a ${luaType(target)} value`);
}

function called(target: LuaValue, values: readonly LuaValue[]): readonly LuaValue[] {
  if (typeof target !== "function") {
    throw new LuaError(`attempt to call a ${luaType(target)} value`);
  }
  return target(...values);
}

function evaluate(list: readonly Expression[], frame: Frame): readonly LuaValue[] {
  const last = list.at(-1);
  if (!last?.all) return list.map((expression) => expression.one(frame));
  return [...list.slice(0, -1).map((expression) => expression.one(frame)), ...last.all(frame)];
}

/** Turns a script into closures while it reads it. It covers what Redis scripts of this repository use. */
class Compiler {
  readonly #tokens: Token[];
  #at = 0;
  #scope = new Scope(undefined);

  constructor(source: string) {
    this.#tokens = tokens(source);
  }

  chunk(): Statement {
    const body = this.#block();
    if (this.#peek().kind !== "end") throw new LuaUnsupported(`"${this.#peek().text}" here`);
    return body;
  }

  #peek(): Token {
    return this.#tokens[this.#at] ?? { kind: "end", text: "" };
  }

  #is(text: string): boolean {
    const token = this.#peek();
    return token.kind === "symbol" && token.text === text;
  }

  #take(text: string): boolean {
    if (!this.#is(text)) return false;
    this.#at += 1;
    return true;
  }

  #expect(text: string): void {
    if (!this.#take(text)) {
      throw new LuaUnsupported(`"${this.#peek().text}" where "${text}" belongs`);
    }
  }

  #name(): string {
    const token = this.#peek();
    if (token.kind !== "name") throw new LuaUnsupported(`"${token.text}" as a name`);
    this.#at += 1;
    return token.text;
  }

  #block(declare: () => void = () => {}): Statement {
    this.#scope.blocks.push(new Map());
    declare();
    const statements: Statement[] = [];
    while (
      !["end", "else", "elseif"].some((word) => this.#is(word)) &&
      this.#peek().kind !== "end"
    ) {
      statements.push(this.#statement());
      this.#take(";");
    }
    this.#scope.blocks.pop();
    return (frame) => {
      for (const statement of statements) {
        const outcome = statement(frame);
        if (outcome !== undefined) return outcome;
      }
      return undefined;
    };
  }

  #loopBlock(declare?: () => void): Statement {
    this.#scope.loops += 1;
    const body = this.#block(declare);
    this.#scope.loops -= 1;
    this.#expect("end");
    return body;
  }

  #statement(): Statement {
    if (this.#take("local")) return this.#local();
    if (this.#take("if")) return this.#if();
    if (this.#take("while")) return this.#while();
    if (this.#take("for")) return this.#for();
    if (this.#take("return")) return this.#return();
    if (this.#take("break")) return () => BREAK;
    if (this.#take("do")) {
      const body = this.#block();
      this.#expect("end");
      return body;
    }
    return this.#assignmentOrCall();
  }

  #local(): Statement {
    if (this.#take("function")) {
      const slot = this.#scope.declare(this.#name());
      const work = this.#function();
      return (frame) => {
        frame.slots[slot] = work.one(frame);
        return undefined;
      };
    }
    const names = [this.#name()];
    while (this.#take(",")) names.push(this.#name());
    const values = this.#take("=") ? this.#expressions() : [];
    const slots = names.map((name) => this.#scope.declare(name));
    return (frame) => {
      const results = evaluate(values, frame);
      for (const [index, slot] of slots.entries()) frame.slots[slot] = results[index];
      return undefined;
    };
  }

  #if(): Statement {
    const branches: Array<{ readonly test: Expression; readonly body: Statement }> = [];
    let otherwise: Statement | undefined;
    do {
      const test = this.#expression();
      this.#expect("then");
      branches.push({ test, body: this.#block() });
    } while (this.#take("elseif"));
    if (this.#take("else")) otherwise = this.#block();
    this.#expect("end");
    return (frame) => {
      const branch = branches.find(({ test }) => truthy(test.one(frame)));
      return (branch?.body ?? otherwise)?.(frame);
    };
  }

  #while(): Statement {
    const test = this.#expression();
    this.#expect("do");
    const body = this.#loopBlock();
    return (frame) => {
      while (truthy(test.one(frame))) {
        const outcome = body(frame);
        if (outcome === BREAK) return undefined;
        if (outcome !== undefined) return outcome;
      }
      return undefined;
    };
  }

  #for(): Statement {
    const names = [this.#name()];
    if (this.#take("=")) return this.#numericFor(names[0]!);
    while (this.#take(",")) names.push(this.#name());
    this.#expect("in");
    if (this.#name() !== "ipairs") throw new LuaUnsupported("a loop over anything but ipairs");
    this.#expect("(");
    const target = this.#expression();
    this.#expect(")");
    this.#expect("do");
    let slots: readonly number[] = [];
    const body = this.#loopBlock(() => {
      slots = names.map((name) => this.#scope.declare(name));
    });
    return (frame) => {
      const values = target.one(frame);
      if (!(values instanceof LuaTable)) throw new LuaError("bad argument to ipairs");
      for (let index = 1; values.get(index) !== undefined; index += 1) {
        frame.slots[slots[0]!] = index;
        if (slots[1] !== undefined) frame.slots[slots[1]] = values.get(index);
        const outcome = body(frame);
        if (outcome === BREAK) return undefined;
        if (outcome !== undefined) return outcome;
      }
      return undefined;
    };
  }

  #numericFor(name: string): Statement {
    const range = this.#expressions();
    this.#expect("do");
    let slot = 0;
    const body = this.#loopBlock(() => {
      slot = this.#scope.declare(name);
    });
    return (frame) => {
      const [from, to, step = 1] = range.map((expression) => arithmetic(expression.one(frame)));
      for (let value = from!; step > 0 ? value <= to! : value >= to!; value += step) {
        frame.slots[slot] = value;
        const outcome = body(frame);
        if (outcome === BREAK) return undefined;
        if (outcome !== undefined) return outcome;
      }
      return undefined;
    };
  }

  #return(): Statement {
    const ends = ["end", "else", "elseif", ";"].some((word) => this.#is(word));
    const values = ends || this.#peek().kind === "end" ? [] : this.#expressions();
    return (frame) => ({ values: evaluate(values, frame) });
  }

  #assignmentOrCall(): Statement {
    const target = this.#suffixed();
    if (!this.#take("=")) {
      const { all } = target;
      if (!all) throw new LuaUnsupported("an expression as a statement");
      return (frame) => {
        all(frame);
        return undefined;
      };
    }
    const { assign } = target;
    if (!assign) throw new LuaUnsupported("this assignment");
    const value = this.#expression();
    return (frame) => {
      assign(frame, value.one(frame));
      return undefined;
    };
  }

  #function(): Expression {
    // Every pass of a loop has its own variables in Lua, but one slot here.
    if (this.#scope.loops > 0) throw new LuaUnsupported("a function inside a loop");
    this.#expect("(");
    const scope = new Scope(this.#scope);
    this.#scope = scope;
    const names: string[] = [];
    while (!this.#take(")")) {
      names.push(this.#name());
      this.#take(",");
    }
    const body = this.#block(() => {
      for (const name of names) scope.declare(name);
    });
    this.#expect("end");
    this.#scope = scope.parent!;
    return {
      one:
        (parent): LuaFunction =>
        (...values) => {
          const slots = names.map((_, index) => values[index]);
          const outcome = body({ slots, parent, globals: parent.globals });
          return typeof outcome === "object" ? outcome.values : [];
        },
    };
  }

  #expressions(): Expression[] {
    const list = [this.#expression()];
    while (this.#take(",")) list.push(this.#expression());
    return list;
  }

  #expression(level = 1): Expression {
    let left = this.#unary();
    for (;;) {
      const token = this.#peek();
      if (token.kind !== "symbol") return left;
      if (token.text === "or" && level <= 1) {
        left = this.#logical(left, 2, (value) => !truthy(value));
        continue;
      }
      if (token.text === "and" && level <= 2) {
        left = this.#logical(left, 3, truthy);
        continue;
      }
      const operator = OPERATORS[token.text];
      if (!operator || operator.level < level) return left;
      this.#at += 1;
      const first = left;
      const second = this.#expression(operator.level + (operator.rightAssociative ? 0 : 1));
      left = { one: (frame) => operator.apply(first.one(frame), second.one(frame)) };
    }
  }

  #logical(left: Expression, level: number, goesOn: (value: LuaValue) => boolean): Expression {
    this.#at += 1;
    const right = this.#expression(level);
    return {
      one(frame) {
        const value = left.one(frame);
        return goesOn(value) ? right.one(frame) : value;
      },
    };
  }

  #unary(): Expression {
    const token = this.#peek();
    const apply = token.kind === "symbol" ? UNARY[token.text] : undefined;
    if (!apply) return this.#simple();
    this.#at += 1;
    const operand = this.#expression(UNARY_LEVEL);
    return { one: (frame) => apply(operand.one(frame)) };
  }

  #simple(): Expression {
    const token = this.#peek();
    if (token.kind === "string" || token.kind === "number") {
      this.#at += 1;
      const value = token.kind === "string" ? token.text : Number(token.text);
      return { one: () => value };
    }
    if (this.#take("nil")) return { one: () => undefined };
    if (this.#take("true")) return { one: () => true };
    if (this.#take("false")) return { one: () => false };
    if (this.#take("function")) return this.#function();
    if (this.#take("{")) return this.#table();
    return this.#suffixed();
  }

  #table(): Expression {
    const list: Expression[] = [];
    const named: Array<readonly [string, Expression]> = [];
    while (!this.#take("}")) {
      const next = this.#tokens[this.#at + 1];
      if (this.#peek().kind === "name" && next?.kind === "symbol" && next.text === "=") {
        const key = this.#name();
        this.#expect("=");
        named.push([key, this.#expression()]);
      } else if (this.#is("[")) throw new LuaUnsupported("computed keys in a table");
      else list.push(this.#expression());
      this.#take(",");
    }
    return {
      one(frame) {
        const table = LuaTable.list(evaluate(list, frame));
        for (const [key, value] of named) table.set(key, value.one(frame));
        return table;
      },
    };
  }

  #suffixed(): Expression {
    let target: Expression;
    if (this.#take("(")) {
      const { one } = this.#expression();
      this.#expect(")");
      target = { one };
    } else target = this.#variable(this.#name());
    for (;;) {
      if (this.#take(".")) {
        const key = this.#name();
        target = this.#index(target, { one: () => key });
      } else if (this.#take("[")) {
        const key = this.#expression();
        this.#expect("]");
        target = this.#index(target, key);
      } else if (this.#take("(")) {
        const values = this.#is(")") ? [] : this.#expressions();
        this.#expect(")");
        const callee = target;
        const all = (frame: Frame) => called(callee.one(frame), evaluate(values, frame));
        target = { all, one: (frame) => all(frame)[0] };
      } else return target;
    }
  }

  #index(target: Expression, key: Expression): Expression {
    return {
      one: (frame) => indexed(target.one(frame), key.one(frame)),
      assign(frame, value) {
        const table = target.one(frame);
        if (!(table instanceof LuaTable)) throw new LuaError("attempt to index a value");
        table.set(key.one(frame), value);
      },
    };
  }

  #variable(name: string): Expression {
    let depth = 0;
    for (let scope: Scope | undefined = this.#scope; scope; scope = scope.parent) {
      const slot = scope.find(name);
      if (slot !== undefined) return local(depth, slot);
      depth += 1;
    }
    return {
      one(frame) {
        if (frame.globals.has(name)) return frame.globals.get(name);
        throw new LuaUnsupported(`the global ${name}`);
      },
    };
  }
}

function local(depth: number, slot: number): Expression {
  const at = (frame: Frame): LuaValue[] => {
    let owner = frame;
    for (let step = 0; step < depth; step += 1) owner = owner.parent!;
    return owner.slots;
  };
  return {
    one: (frame) => at(frame)[slot],
    assign(frame, value) {
      at(frame)[slot] = value;
    },
  };
}

const compiled = new Map<string, Statement>();

/** Runs a script to its end. Returns its first value. */
export function runLua(source: string, globals: Readonly<Record<string, LuaValue>>): LuaValue {
  let script = compiled.get(source);
  if (!script) {
    script = new Compiler(source).chunk();
    compiled.set(source, script);
  }
  const names = new Map(Object.entries({ ...LUA_LIBRARY, ...globals }));
  const outcome = script({ slots: [], parent: undefined, globals: names });
  return typeof outcome === "object" ? outcome.values[0] : undefined;
}
