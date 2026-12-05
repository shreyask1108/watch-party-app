-- Release a seat immediately (specs/technical/003-party-service.md §9b).
-- Shared with the realtime service's LEAVE handling. Touches party keys only:
-- the caller ZREMs seat:reconnect afterwards (000-architecture.md §6).
-- KEYS[1] party:{pid}:members  KEYS[2] party:{pid}:profiles
-- ARGV[1] user_id
-- The profile stays: only `ready` resets, so `muted` survives leave and rejoin.
-- Returns 1 if a member was removed, 0 if the user held no seat.
local removed = redis.call('HDEL', KEYS[1], ARGV[1])
local raw = redis.call('HGET', KEYS[2], ARGV[1])
if raw then
  local profile = cjson.decode(raw)
  profile.ready = false
  redis.call('HSET', KEYS[2], ARGV[1], cjson.encode(profile))
end
return removed
