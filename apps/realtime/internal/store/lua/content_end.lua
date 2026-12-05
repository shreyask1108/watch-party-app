-- The content sweeper (specs/technical/002-realtime-service.md §3.4, §8): re-check
-- the party is still PLAYING and its derived position has reached the end,
-- then CONTENT_ENDED. Party keys only: the caller ZADDs idle:deadlines before
-- and removes or re-scores the content:ends entry after (000 §6).
-- KEYS[1] party:{pid}:state
-- ARGV[1] now (server epoch ms)  ARGV[2] TTL seconds
-- Returns {'OK', HGETALL state...} | {'LATER', projected end} | {'SKIP'}.
local state = KEYS[1]
local now = tonumber(ARGV[1])
local f = redis.call('HMGET', state, 'status', 'position_ms', 'anchor_at', 'duration_ms')
if f[1] ~= 'PLAYING' then return {'SKIP'} end
local position, anchor, duration = tonumber(f[2]) or 0, tonumber(f[3]) or 0, tonumber(f[4]) or 0
local ends = anchor + (duration - position)
if now < ends then return {'LATER', string.format('%d', ends)} end

redis.call('HSET', state, 'status', 'CONTENT_ENDED',
  'position_ms', string.format('%d', duration), 'anchor_at', string.format('%d', now))
redis.call('HINCRBY', state, 'seq', 1)
redis.call('EXPIRE', state, ARGV[2])
local out = redis.call('HGETALL', state)
table.insert(out, 1, 'OK')
return out
