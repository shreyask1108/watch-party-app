-- Host absence starts (specs/technical/002-realtime-service.md §7.3). Runs after
-- disconnect.lua or stale.lua has marked the host RECONNECTING. Party keys only:
-- the caller ZADDs grace:deadlines before (at the shortest possible deadline)
-- and re-scores it to the real one after (000 §6).
-- KEYS[1] party:{pid}:state  KEYS[2] party:{pid}:members
-- ARGV[1] host user_id  ARGV[2] now (server epoch ms)  ARGV[3] grace ms
-- ARGV[4] flap grace ms  ARGV[5] flap window ms  ARGV[6] flap limit
-- ARGV[7] TTL seconds
-- Returns {'OK', HGETALL state...} | {'SKIP'}.
-- Skips unless the party is live, the user is its host, the host is still
-- RECONNECTING (not back already), and no absence is already running.
local state, uid = KEYS[1], ARGV[1]
local now = tonumber(ARGV[2])
local f = redis.call('HMGET', state, 'status', 'host_user_id', 'host_absent_since',
  'position_ms', 'anchor_at', 'duration_ms', 'host_absences')
if not f[1] or f[1] == 'ENDED' or f[2] ~= uid then return {'SKIP'} end
if f[3] and f[3] ~= '' then return {'SKIP'} end
local member = redis.call('HGET', KEYS[2], uid)
if not member then return {'SKIP'} end
local _, presence = string.match(member, '^([^|]*)|([^|]*)')
if presence ~= 'RECONNECTING' then return {'SKIP'} end

-- Flap cap: the episodes that started within the window, this one included.
-- More than the limit → the short grace.
local window, kept = tonumber(ARGV[5]), {}
for t in string.gmatch(f[7] or '', '[^,]+') do
  if tonumber(t) and tonumber(t) > now - window then table.insert(kept, t) end
end
table.insert(kept, string.format('%d', now))
local grace = tonumber(ARGV[3])
if #kept > tonumber(ARGV[6]) then grace = tonumber(ARGV[4]) end

-- Where the room was when the host dropped: derived, never counted (000 §5.2).
local position, anchor, duration = tonumber(f[4]) or 0, tonumber(f[5]) or 0, tonumber(f[6]) or 0
if f[1] == 'PLAYING' then position = position + (now - anchor) end
if duration > 0 and position > duration then position = duration end
if position < 0 then position = 0 end

redis.call('HSET', state,
  'host_absent_since', string.format('%d', now),
  'grace_deadline', string.format('%d', now + grace),
  'position_at_host_disconnect', string.format('%d', position),
  'host_absences', table.concat(kept, ','))
redis.call('HINCRBY', state, 'seq', 1)
redis.call('EXPIRE', state, ARGV[7])
local out = redis.call('HGETALL', state)
table.insert(out, 1, 'OK')
return out
