-- Atomic seat claim (specs/technical/003-party-service.md §5.2).
-- KEYS[1] party:{pid}:state   KEYS[2] party:{pid}:members  KEYS[3] party:{pid}:kicked
-- ARGV[1] user_id  ARGV[2] device_id  ARGV[3] device label ('' if none)
-- ARGV[4] force hand-off ('1' or '0')  ARGV[5] channel party:{pid}
-- ARGV[6] members TTL, seconds  ARGV[7] reconnect mode ('1': never add a seat, §5.3)
-- Members values are "device_id|status|label". Seats are keyed on user_id:
-- rejoin, hand-off, and seat-hold reconnect never change HLEN.
local state, members = KEYS[1], KEYS[2]
local uid, device, label = ARGV[1], ARGV[2], ARGV[3]

local status = redis.call('HGET', state, 'status')
if not status then return {'NO_STATE'} end
if status == 'ENDED' then return {'ENDED'} end
-- Removed by the host: refused for the party's lifetime (002 §5).
if redis.call('SISMEMBER', KEYS[3], uid) == 1 then return {'KICKED'} end

local current = redis.call('HGET', members, uid)
-- Reconnect checks membership; only a first join with an invite adds a seat.
if not current and ARGV[7] == '1' then return {'NOT_MEMBER'} end
if current then
  local d, s, l = string.match(current, '^([^|]*)|([^|]*)|?(.*)$')
  if d == device then return {'OK', 'SAME'} end
  if s == 'RECONNECTING' then
    redis.call('HSET', members, uid, device .. '|RECONNECTING|' .. label)
    return {'OK', 'RECONNECT'}
  end
  if ARGV[4] ~= '1' then return {'DEVICE_CONFLICT', l or ''} end
  redis.call('HSET', members, uid, device .. '|HANDOFF_PENDING|' .. label)
  -- A deadline, not a flag: readers treat it as absent once passed.
  local t = redis.call('TIME')
  local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
  redis.call('HSET', state, 'expected_reconnect:' .. uid, string.format('%d', now + 60000))
  redis.call('PUBLISH', ARGV[5], cjson.encode({
    target = { userId = uid, deviceId = d },
    message = { type = 'FORCE_DISCONNECT', reason = 'HANDOFF' },
  }))
  return {'OK', 'HANDOFF'}
end

local capacity = tonumber(redis.call('HGET', state, 'capacity'))
if redis.call('HLEN', members) >= capacity then return {'PARTY_FULL'} end
redis.call('HSET', members, uid, device .. '|JOINING|' .. label)
redis.call('EXPIRE', members, ARGV[6])
-- Peak is raised where seats are added, never on connect (003 §5.2).
local count = redis.call('HLEN', members)
local peak = tonumber(redis.call('HGET', state, 'peak_participants')) or 0
if count > peak then redis.call('HSET', state, 'peak_participants', count) end
return {'OK', 'NEW'}
