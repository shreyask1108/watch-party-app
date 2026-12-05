-- Write party state only if absent: initial seed on create (§3 step 9) and
-- rehydration from Postgres (§5.1). Never overwrites live state.
-- KEYS[1] party:{pid}:state
-- ARGV[1] TTL seconds, ARGV[2..] field/value pairs
-- Returns 1 if written, 0 if state already existed.
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('HSET', KEYS[1], unpack(ARGV, 2))
redis.call('EXPIRE', KEYS[1], ARGV[1])
return 1
