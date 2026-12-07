-- Ticket redemption, steps 4–5 (specs/technical/002-realtime-service.md §2).
-- Party keys only: the caller ZREMs seat:reconnect and ZADDs heartbeats
-- afterwards (000 §6). Connecting counts as a heartbeat (002 §7.1).
-- KEYS[1] party:{pid}:state  KEYS[2] party:{pid}:members  KEYS[3] party:{pid}:profiles
-- KEYS[4] party:{pid}:heartbeats
-- ARGV[1] user_id  ARGV[2] device_id  ARGV[3] display name  ARGV[4] TTL seconds
-- ARGV[5] now (server epoch ms)
-- Returns {'OK', previous status, host_user_id} | {'NO_STATE'} | {'ENDED'} |
-- {'NOT_MEMBER'} | {'DEVICE_MISMATCH'}.
-- A previous CONNECTED or BUFFERING means another tab on this device may still
-- be open; the caller replaces it (002 §2).
local state, members, profiles = KEYS[1], KEYS[2], KEYS[3]
local uid, device = ARGV[1], ARGV[2]

if redis.call('EXISTS', state) == 0 then return {'NO_STATE'} end
-- An ended party takes no connect and no write: the 1h expiry end_party.lua
-- set stays final (plan 012, 002 §2 step 4, §9 step 5).
if redis.call('HGET', state, 'status') == 'ENDED' then return {'ENDED'} end
local current = redis.call('HGET', members, uid)
if not current then return {'NOT_MEMBER'} end
local d, previous, label = string.match(current, '^([^|]*)|([^|]*)|?(.*)$')
if d ~= device then return {'DEVICE_MISMATCH'} end

redis.call('HSET', members, uid, device .. '|CONNECTED|' .. (label or ''))
redis.call('HSET', KEYS[4], uid, ARGV[5])
redis.call('EXPIRE', KEYS[4], ARGV[4])

local profile = { muted = false, ready = false }
local raw = redis.call('HGET', profiles, uid)
if raw then profile = cjson.decode(raw) end
profile.displayName = ARGV[3]
redis.call('HSET', profiles, uid, cjson.encode(profile))
redis.call('EXPIRE', profiles, ARGV[4])

-- Hand-off complete (002 §10).
redis.call('HDEL', state, 'expected_reconnect:' .. uid)
return {'OK', previous or '', redis.call('HGET', state, 'host_user_id') or ''}
