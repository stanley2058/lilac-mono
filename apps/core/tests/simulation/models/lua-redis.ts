import { LuaError, LuaTable, LuaUnsupported, type LuaValue } from "./lua-values";
import { RedisStatus, type RedisReply } from "./redis-commands";
import type { RedisReplyError } from "./redis-streams";

export function toLua(reply: RedisReply): LuaValue {
  if (reply === null) return false;
  if (reply instanceof RedisStatus) return LuaTable.record({ ok: reply.text });
  if (typeof reply === "object") return LuaTable.list(reply.map(toLua));
  return reply;
}

export function fromLua(value: LuaValue): RedisReply {
  if (value === undefined || value === false) return null;
  if (value === true) return 1;
  if (typeof value === "number") return Math.trunc(value);
  if (typeof value === "string") return value;
  if (!(value instanceof LuaTable)) throw new LuaUnsupported("this result of a script");
  const status = value.get("ok");
  return typeof status === "string" ? new RedisStatus(status) : value.list.map(fromLua);
}

/** Lets a script catch the error of a command, and gives the client the error itself. */
export class CommandFailed extends LuaError {
  constructor(readonly reply: RedisReplyError) {
    super(reply.message);
  }
}

export function toArgument(value: LuaValue): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  throw new LuaError("Lua redis lib command arguments must be strings or integers");
}
