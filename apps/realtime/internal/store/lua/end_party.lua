-- End a party (specs/technical/002-realtime-service.md §9). Party keys only: the
-- caller removes the party from the timer sets afterwards (000 §6).
-- KEYS[1] party:{pid}:state  KEYS[2] party:{pid}:members  KEYS[3] party:{pid}:profiles
-- KEYS[4] party:{pid}:watched  KEYS[5] party:{pid}:heartbeats  KEYS[6] party:{pid}:chat
-- KEYS[7] party:{pid}:kicked
-- ARGV[1] mode: HOST_ENDED | HOST_TIMEOUT | IDLE
-- ARGV[2] host user_id (HOST_ENDED)  ARGV[3] now (server epoch ms)
-- ARGV[4] shortened TTL seconds  ARGV[5] idle limit ms (IDLE)
-- Returns {'OK', HGETALL state...} with end_reason set | {'LATER', score} |
-- {'SKIP'} | {error code}.
-- HOST_TIMEOUT and IDLE come from sweepers and re-check here, on the party's
-- slot, so a host returning at the last moment and a concurrent second
-- sweeper both serialize against this script (§8).
local state, mode = KEYS[1], ARGV[1]
local now = tonumber(ARGV[3])

local f = redis.call('HMGET', state, 'status', 'host_user_id', 'host_absent_since',
  'grace_deadline', 'anchor_at')
if not f[1] then
  if mode == 'HOST_ENDED' then return {'NO_STATE'} end
  return {'SKIP'}
end

local reason = mode
if mode == 'HOST_ENDED' then
  if f[2] ~= ARGV[2] then return {'NOT_HOST'} end
  if f[1] == 'ENDED' then return {'PARTY_ENDED'} end
elseif f[1] == 'ENDED' then
  return {'SKIP'}
elseif mode == 'HOST_TIMEOUT' then
  -- The host came back: grace was cancelled.
  if not f[3] or f[3] == '' then return {'SKIP'} end
  local deadline = tonumber(f[4])
  -- A later episode's deadline: not due yet.
  if deadline and deadline > now then return {'LATER', f[4]} end
elseif mode == 'IDLE' then
  -- Nobody in the room: members still JOINING have a seat but never arrived.
  local present = 0
  local all = redis.call('HVALS', KEYS[2])
  for _, v in ipairs(all) do
    local _, presence = string.match(v, '^([^|]*)|([^|]*)')
    if presence ~= 'JOINING' then present = present + 1 end
  end
  if present == 0 then
    -- Every connect records a beat, so no beats means nobody ever entered:
    -- ABANDONED. A room that emptied after people came is IDLE.
    if redis.call('HLEN', KEYS[5]) == 0 then reason = 'ABANDONED' else reason = 'IDLE' end
  elseif f[1] == 'CONTENT_ENDED' then
    -- Activity: the title ending (its anchor), or the latest chat message.
    local last = tonumber(f[5]) or 0
    local tail = redis.call('LINDEX', KEYS[6], -1)
    if tail then
      local ok, msg = pcall(cjson.decode, tail)
      if ok and tonumber(msg.serverTs) and tonumber(msg.serverTs) > last then last = tonumber(msg.serverTs) end
    end
    local due = last + tonumber(ARGV[5])
    if due > now then return {'LATER', string.format('%d', due)} end
  else
    return {'SKIP'}
  end
else
  return {'INVALID_COMMAND'}
end

redis.call('HSET', state, 'status', 'ENDED', 'end_reason', reason)
redis.call('HINCRBY', state, 'seq', 1)
-- Leave keys to TTL, shortened (§9 step 5). This expiry is final: once status
-- is ENDED, connect.lua, chat.lua and heartbeat.lua write nothing (plan 012).
for _, k in ipairs(KEYS) do redis.call('EXPIRE', k, ARGV[4]) end

local out = redis.call('HGETALL', state)
table.insert(out, 1, 'OK')
return out
