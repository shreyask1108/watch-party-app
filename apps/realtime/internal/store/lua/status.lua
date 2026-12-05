-- STATUS from a client (002 §1.3): presence and `ready` for that member.
-- KEYS[1] party:{pid}:state  KEYS[2] party:{pid}:members  KEYS[3] party:{pid}:profiles
-- ARGV[1] user_id  ARGV[2] device_id  ARGV[3] LOADING | READY | BUFFERING | PLAYING
-- Returns {'CHANGED', member value, profile JSON, host_user_id} | {'SAME'} | {'NOT_MEMBER'}.
-- Only the device holding the seat counts: a socket being handed off is ignored.
local uid, device, status = ARGV[1], ARGV[2], ARGV[3]
local current = redis.call('HGET', KEYS[2], uid)
if not current then return {'NOT_MEMBER'} end
local d, presence, label = string.match(current, '^([^|]*)|([^|]*)|?(.*)$')
if d ~= device then return {'NOT_MEMBER'} end

local profile = { displayName = '', muted = false, ready = false }
local raw = redis.call('HGET', KEYS[3], uid)
if raw then profile = cjson.decode(raw) end

local nextPresence, nextReady = presence, profile.ready
if status == 'BUFFERING' then
  if presence == 'CONNECTED' then nextPresence = 'BUFFERING' end
elseif presence == 'BUFFERING' then
  nextPresence = 'CONNECTED'
end
if status == 'LOADING' then nextReady = false end
if status == 'READY' then nextReady = true end

if nextPresence == presence and nextReady == profile.ready then return {'SAME'} end
local member = d .. '|' .. nextPresence .. '|' .. (label or '')
redis.call('HSET', KEYS[2], uid, member)
profile.ready = nextReady
raw = cjson.encode(profile)
redis.call('HSET', KEYS[3], uid, raw)
return {'CHANGED', member, raw, redis.call('HGET', KEYS[1], 'host_user_id') or ''}
