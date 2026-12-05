-- Host playback command, atomic (specs/technical/002-realtime-service.md §3.3).
-- KEYS[1] party:{pid}:state
-- ARGV[1] user_id  ARGV[2] PLAY|PAUSE|SEEK  ARGV[3] SEEK target ms ('' otherwise)
-- ARGV[4] TTL seconds
-- Returns {'OK', HGETALL state..., 'from_ms', position before} or {error code}.
local state = KEYS[1]
local uid, action = ARGV[1], ARGV[2]

local f = redis.call('HMGET', state, 'status', 'position_ms', 'anchor_at', 'duration_ms', 'host_user_id')
local status = f[1]
if not status then return {'NO_STATE'} end
-- Authorization on every message, against the live state (002 §3.1).
if f[5] ~= uid then return {'NOT_HOST'} end
if status == 'ENDED' then return {'PARTY_ENDED'} end
if not (status == 'PLAYING' or status == 'PAUSED' or status == 'READY'
    or (status == 'CONTENT_ENDED' and action == 'SEEK')) then
  return {'INVALID_STATE'}
end

-- Redis TIME, not the node clock: one clock for every anchor (002 §3.3).
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local position, anchor, duration = tonumber(f[2]) or 0, tonumber(f[3]) or 0, tonumber(f[4]) or 0

local current = position
if status == 'PLAYING' then current = position + (now - anchor) end
if duration > 0 and current > duration then current = duration end

if action == 'PAUSE' then
  position, status = current, 'PAUSED'
elseif action == 'PLAY' then
  position, status = current, 'PLAYING'
else
  position = math.max(0, math.min(tonumber(ARGV[3]), duration))
  if status == 'CONTENT_ENDED' then status = 'PAUSED' end
end

redis.call('HSET', state, 'status', status,
  'position_ms', string.format('%d', position), 'anchor_at', string.format('%d', now))
redis.call('HINCRBY', state, 'seq', 1)
redis.call('EXPIRE', state, ARGV[4])
local out = redis.call('HGETALL', state)
table.insert(out, 1, 'OK')
-- The derived position just before the command, for playback_command (004 §3).
table.insert(out, 'from_ms')
table.insert(out, string.format('%d', current))
return out
