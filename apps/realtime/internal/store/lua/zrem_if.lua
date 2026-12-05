-- Remove a sorted-set entry only if its score is still the one the caller
-- read: a newer write (a fresh heartbeat, a later deadline) survives. Global
-- key only (000 §6).
-- KEYS[1] sorted set  ARGV[1] member  ARGV[2] score the caller read
local s = redis.call('ZSCORE', KEYS[1], ARGV[1])
if s and tonumber(s) == tonumber(ARGV[2]) then return redis.call('ZREM', KEYS[1], ARGV[1]) end
return 0
