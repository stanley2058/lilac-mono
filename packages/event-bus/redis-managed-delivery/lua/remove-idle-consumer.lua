-- A read can reach Redis after its connection has closed at the bus. Between a separate check and the
-- removal, its entry would leave the group with the consumer.
if #redis.call("XPENDING", KEYS[1], ARGV[1], "-", "+", 1, ARGV[2]) > 0 then return 0 end
redis.call("XGROUP", "DELCONSUMER", KEYS[1], ARGV[1], ARGV[2])
return 1
