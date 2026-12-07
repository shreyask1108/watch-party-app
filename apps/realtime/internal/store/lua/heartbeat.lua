-- HEARTBEAT (002 §7.1): credit watch time while the party is PLAYING
-- (004 §4), and restore a member wrongly left RECONNECTING while this socket
-- is plainly alive. Records the beat for the cross-node liveness sweeper
-- (002 §8). Party keys only: the caller ZREMs seat:reconnect and ZADDs
-- heartbeats (000 §6).
-- KEYS[1] party:{pid}:state  KEYS[2] party:{pid}:members  KEYS[3] party:{pid}:profiles
-- KEYS[4] party:{pid}:watched  KEYS[5] party:{pid}:heartbeats
-- ARGV[1] user_id  ARGV[2] device_id  ARGV[3] credit ms  ARGV[4] TTL seconds
-- ARGV[5] now (server epoch ms)
-- Returns {'RESTORED', member value, profile JSON, host_user_id} | {'OK'} |
-- {'NOT_MEMBER'} | {'ENDED'}.
-- An ended (or expired) party takes no write, so the heartbeats key keeps the
-- 1h expiry end_party.lua set (plan 012, 002 §7.1).
local uid, device = ARGV[1], ARGV[2]
local status = redis.call('HGET', KEYS[1], 'status')
if not status or status == 'ENDED' then return {'ENDED'} end
local current = redis.call('HGET', KEYS[2], uid)
if not current then return {'NOT_MEMBER'} end
local d, presence, label = string.match(current, '^([^|]*)|([^|]*)|?(.*)$')
if d ~= device then return {'NOT_MEMBER'} end

redis.call('HSET', KEYS[5], uid, ARGV[5])
redis.call('EXPIRE', KEYS[5], ARGV[4])

local f = redis.call('HMGET', KEYS[1], 'status', 'host_user_id')
if f[1] == 'PLAYING' and tonumber(ARGV[3]) > 0 then
  redis.call('HINCRBY', KEYS[4], uid, ARGV[3])
  redis.call('EXPIRE', KEYS[4], ARGV[4])
end

if presence ~= 'RECONNECTING' then return {'OK'} end
local member = d .. '|CONNECTED|' .. (label or '')
redis.call('HSET', KEYS[2], uid, member)
return {'RESTORED', member, redis.call('HGET', KEYS[3], uid) or '', f[2] or ''}
