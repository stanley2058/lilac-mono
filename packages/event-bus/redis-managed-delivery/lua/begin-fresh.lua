if not type_is(KEYS[1], "stream", true) then return {"panic", "source-type"} end
if not type_is(KEYS[2], "hash", true) then return {"panic", "state-type"} end
if not type_is(KEYS[3], "zset", true) or not type_is(KEYS[4], "zset", true) or not type_is(KEYS[5], "zset", true) then
  return {"panic", "index-type"}
end
-- A refused entry stays pending without state, and recovery hands it out in its turn.
if ARGV[8] == "1" and oldest_open(KEYS[1], ARGV[2], ARGV[9]) ~= ARGV[1] then return {"stale"} end
local has_state = redis.call("EXISTS", KEYS[2]) ~= 0
if not has_state and (redis.call("ZSCORE", KEYS[3], ARGV[1]) or redis.call("ZSCORE", KEYS[4], ARGV[1])
  or redis.call("ZSCORE", KEYS[5], ARGV[1])) then return {"panic", "index-orphan"} end
local owner = pending_owner(KEYS[1], ARGV[2], ARGV[1])
if owner == nil then
  -- Another consumer can settle the entry before this command arrives, or Redis has lost the read in a
  -- restart. The group then hands the entry out again.
  if not has_state then return {"stale"} end
  return {"panic", "pending-missing"}
end
if owner == false then return {"panic", "pending-malformed"} end
if not source_exists(KEYS[1], ARGV[1]) then return {"panic", "source-missing"} end
if owner ~= ARGV[3] or has_state then return {"stale"} end
local deadline = now_ms() + tonumber(ARGV[7])
redis.call("HSET", KEYS[2],
  "version", "2", "id", ARGV[1], "delivery_id", ARGV[4], "state", "claimed",
  "attempt", "0", "token", ARGV[5], "owner_id", ARGV[6], "consumer_id", ARGV[3],
  "lease_deadline", tostring(deadline))
redis.call("ZADD", KEYS[4], deadline, ARGV[1])
redis.call("ZREM", KEYS[3], ARGV[1])
redis.call("ZREM", KEYS[5], ARGV[1])
return {"claimed", "0", ARGV[5], ARGV[4], tostring(deadline)}
