-- Remove a heartbeats entry only if no newer beat has replaced it since the
-- sweeper read it. Global key only (000 §6).
-- KEYS[1] heartbeats  ARGV[1] member  ARGV[2] score the sweeper read
local s = redis.call('ZSCORE', KEYS[1], ARGV[1])
if s and tonumber(s) == tonumber(ARGV[2]) then return redis.call('ZREM', KEYS[1], ARGV[1]) end
return 0
