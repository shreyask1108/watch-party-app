-- The liveness sweeper (002 §8): a member still CONNECTED or BUFFERING whose
-- last heartbeat, on any node, is older than the cutoff has lost its socket
-- without a clean disconnect (e.g. its node was killed). Hold the seat as a
-- drop would (002 §7.2). Party keys only: the caller ZADDs seat:reconnect
-- before and removes the heartbeats entry after (000 §6).
-- KEYS[1] party:{pid}:state  KEYS[2] party:{pid}:members  KEYS[3] party:{pid}:profiles
-- KEYS[4] party:{pid}:heartbeats
-- ARGV[1] user_id  ARGV[2] cutoff (server epoch ms)
-- Returns {'RECONNECTING', member value, profile JSON, host_user_id} | {'SKIP'}.
local uid = ARGV[1]
local f = redis.call('HMGET', KEYS[1], 'status', 'host_user_id')
if not f[1] or f[1] == 'ENDED' then return {'SKIP'} end
local current = redis.call('HGET', KEYS[2], uid)
if not current then return {'SKIP'} end
local d, presence, label = string.match(current, '^([^|]*)|([^|]*)|?(.*)$')
if presence ~= 'CONNECTED' and presence ~= 'BUFFERING' then return {'SKIP'} end
local beat = tonumber(redis.call('HGET', KEYS[4], uid))
if beat and beat >= tonumber(ARGV[2]) then return {'SKIP'} end

local member = d .. '|RECONNECTING|' .. (label or '')
redis.call('HSET', KEYS[2], uid, member)
return {'RECONNECTING', member, redis.call('HGET', KEYS[3], uid) or '', f[2] or ''}
