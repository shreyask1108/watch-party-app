-- Release a seat immediately (specs/technical/003-party-service.md §9b).
-- Shared with the realtime service's LEAVE handling.
-- KEYS[1] party:{pid}:members  KEYS[2] seat:reconnect
-- ARGV[1] user_id  ARGV[2] "pid:user_id"
-- Returns 1 if a member was removed, 0 if the user held no seat.
local removed = redis.call('HDEL', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[2])
return removed
