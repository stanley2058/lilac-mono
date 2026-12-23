local now = now_ms()
for _, index_key in ipairs(KEYS) do
  for _, id in ipairs(redis.call("ZRANGE", index_key, 0, -1)) do
    local key = ARGV[1] .. id
    local owner = redis.call("HGET", key, "owner_id")
    if owner and (owner == ARGV[2]) == (ARGV[3] == "own") then
      redis.call("HSET", key, "lease_deadline", tostring(now))
      redis.call("ZADD", index_key, now, id)
    end
  end
end
