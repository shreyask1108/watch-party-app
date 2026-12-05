-- Host return (specs/technical/002-realtime-service.md §7.3): clear the absence;
-- keep position_at_host_disconnect for the "jump back" offer. Party keys only:
-- the caller ZREMs grace:deadlines afterwards (000 §6).
-- KEYS[1] party:{pid}:state
-- ARGV[1] host user_id  ARGV[2] TTL seconds
-- Returns {'OK', HGETALL state...} | {'SKIP'} (not the host, no absence, or ended).
local state = KEYS[1]
local f = redis.call('HMGET', state, 'status', 'host_user_id', 'host_absent_since')
if not f[1] or f[1] == 'ENDED' or f[2] ~= ARGV[1] then return {'SKIP'} end
if not f[3] or f[3] == '' then return {'SKIP'} end
redis.call('HSET', state, 'host_absent_since', '', 'grace_deadline', '')
redis.call('HINCRBY', state, 'seq', 1)
redis.call('EXPIRE', state, ARGV[2])
local out = redis.call('HGETALL', state)
table.insert(out, 1, 'OK')
return out
