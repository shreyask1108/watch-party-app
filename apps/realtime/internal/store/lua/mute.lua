-- Host MUTE { userId, muted } (002 §5): absolute, never a toggle.
-- KEYS[1] party:{pid}:state  KEYS[2] party:{pid}:members  KEYS[3] party:{pid}:profiles
-- ARGV[1] host user_id  ARGV[2] target user_id  ARGV[3] '1' to mute, '0' to unmute
-- Returns 'OK' or an error code.
local f = redis.call('HMGET', KEYS[1], 'status', 'host_user_id')
if not f[1] then return 'PARTY_ENDED' end
if f[2] ~= ARGV[1] then return 'NOT_HOST' end
if f[1] == 'ENDED' then return 'PARTY_ENDED' end
if ARGV[2] == f[2] or redis.call('HEXISTS', KEYS[2], ARGV[2]) == 0 then return 'INVALID_COMMAND' end
local profile = { displayName = '', ready = false }
local raw = redis.call('HGET', KEYS[3], ARGV[2])
if raw then profile = cjson.decode(raw) end
profile.muted = ARGV[3] == '1'
redis.call('HSET', KEYS[3], ARGV[2], cjson.encode(profile))
return 'OK'
