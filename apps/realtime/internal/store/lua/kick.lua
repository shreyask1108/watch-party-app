-- Host KICK { userId } (002 §5): remember the kick, then release_seat.lua's
-- steps. Party keys only; the caller ZREMs seat:reconnect afterwards (000 §6).
-- KEYS[1] party:{pid}:state  KEYS[2] party:{pid}:members  KEYS[3] party:{pid}:profiles
-- KEYS[4] party:{pid}:kicked
-- ARGV[1] host user_id  ARGV[2] target user_id  ARGV[3] party TTL seconds
-- Returns {'OK', displayName} or {error code}.
local f = redis.call('HMGET', KEYS[1], 'status', 'host_user_id')
if not f[1] then return {'PARTY_ENDED'} end
if f[2] ~= ARGV[1] then return {'NOT_HOST'} end
if f[1] == 'ENDED' then return {'PARTY_ENDED'} end
if ARGV[2] == f[2] or redis.call('HEXISTS', KEYS[2], ARGV[2]) == 0 then return {'INVALID_COMMAND'} end
redis.call('SADD', KEYS[4], ARGV[2])
redis.call('EXPIRE', KEYS[4], ARGV[3])
-- release_seat.lua: drop the seat; keep the profile with ready reset.
redis.call('HDEL', KEYS[2], ARGV[2])
local name = ''
local raw = redis.call('HGET', KEYS[3], ARGV[2])
if raw then
  local profile = cjson.decode(raw)
  profile.ready = false
  name = profile.displayName or ''
  redis.call('HSET', KEYS[3], ARGV[2], cjson.encode(profile))
end
return {'OK', name}
