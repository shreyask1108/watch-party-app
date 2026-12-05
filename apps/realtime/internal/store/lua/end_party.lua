-- End a party (specs/technical/002-realtime-service.md §9). Party keys only: the
-- caller ZREMs the party from the timer sets afterwards (000 §6).
-- KEYS[1] party:{pid}:state  KEYS[2] party:{pid}:members  KEYS[3] party:{pid}:profiles
-- KEYS[4] party:{pid}:watched  KEYS[5] party:{pid}:heartbeats
-- ARGV[1] user_id, or '' for a system end  ARGV[2] shortened TTL seconds
-- Returns {'OK', HGETALL state...} or {error code}.
local state = KEYS[1]

local f = redis.call('HMGET', state, 'status', 'host_user_id')
if not f[1] then return {'NO_STATE'} end
if ARGV[1] ~= '' and f[2] ~= ARGV[1] then return {'NOT_HOST'} end
if f[1] == 'ENDED' then return {'PARTY_ENDED'} end

redis.call('HSET', state, 'status', 'ENDED')
redis.call('HINCRBY', state, 'seq', 1)
-- Leave keys to TTL, shortened (§9 step 5).
for _, k in ipairs(KEYS) do redis.call('EXPIRE', k, ARGV[2]) end

local out = redis.call('HGETALL', state)
table.insert(out, 1, 'OK')
return out
