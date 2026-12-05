-- The seats sweeper (002 §8): re-check the member is still RECONNECTING, then
-- release_seat.lua's steps. Party keys only: the caller ZREMs the timer entry
-- afterwards, whether or not the re-check passed (000 §6).
-- KEYS[1] party:{pid}:state  KEYS[2] party:{pid}:members  KEYS[3] party:{pid}:profiles
-- ARGV[1] user_id
-- Returns {'RELEASED', displayName} | {'KEPT'}.
local uid = ARGV[1]
local current = redis.call('HGET', KEYS[2], uid)
if not current then return {'KEPT'} end
local _, presence = string.match(current, '^([^|]*)|([^|]*)')
if presence ~= 'RECONNECTING' then return {'KEPT'} end
-- The host's absence is host grace (002 §7.3), never a seat release.
if redis.call('HGET', KEYS[1], 'host_user_id') == uid then return {'KEPT'} end

redis.call('HDEL', KEYS[2], uid)
local name = ''
local raw = redis.call('HGET', KEYS[3], uid)
if raw then
  local profile = cjson.decode(raw)
  profile.ready = false
  name = profile.displayName or ''
  redis.call('HSET', KEYS[3], uid, cjson.encode(profile))
end
return {'RELEASED', name}
