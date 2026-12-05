-- SELECT_CONTENT, steps 3–4 (specs/technical/002-realtime-service.md §3.5). The
-- caller has already validated the title with the party service.
-- KEYS[1] party:{pid}:state  KEYS[2] party:{pid}:profiles
-- ARGV[1] user_id  ARGV[2] content_id  ARGV[3] duration_ms  ARGV[4] content metadata JSON
-- ARGV[5] TTL seconds
-- Returns {'OK', HGETALL state...} or {error code}.
local state, profiles = KEYS[1], KEYS[2]

local f = redis.call('HMGET', state, 'status', 'host_user_id')
local status = f[1]
if not status then return {'NO_STATE'} end
if f[2] ~= ARGV[1] then return {'NOT_HOST'} end
if status == 'ENDED' then return {'PARTY_ENDED'} end
if not (status == 'LOBBY' or status == 'READY' or status == 'CONTENT_ENDED') then
  return {'INVALID_STATE'}
end

local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
redis.call('HSET', state, 'status', 'READY', 'content_id', ARGV[2], 'duration_ms', ARGV[3],
  'content', ARGV[4], 'position_ms', '0', 'anchor_at', string.format('%d', now))
redis.call('HINCRBY', state, 'seq', 1)
redis.call('EXPIRE', state, ARGV[5])

-- Everyone must load the new title before they're ready again.
local all = redis.call('HGETALL', profiles)
for i = 1, #all, 2 do
  local p = cjson.decode(all[i + 1])
  p.ready = false
  redis.call('HSET', profiles, all[i], cjson.encode(p))
end

local out = redis.call('HGETALL', state)
table.insert(out, 1, 'OK')
return out
