-- A socket dropped (002 §7.2): hold the seat as RECONNECTING. Party keys only:
-- the caller ZADDs seat:reconnect before this script (000 §6).
-- KEYS[1] party:{pid}:state  KEYS[2] party:{pid}:members  KEYS[3] party:{pid}:profiles
-- ARGV[1] user_id  ARGV[2] device_id
-- Returns {'RECONNECTING', member value, profile JSON, host_user_id} | {'SKIP'}.
-- Skips when the seat is no longer this device's (left, removed, handed off),
-- when a hand-off to another device is confirmed and not yet expired (002 §10),
-- and when the party has ended.
local uid, device = ARGV[1], ARGV[2]
local f = redis.call('HMGET', KEYS[1], 'status', 'host_user_id', 'expected_reconnect:' .. uid)
if not f[1] or f[1] == 'ENDED' then return {'SKIP'} end
local current = redis.call('HGET', KEYS[2], uid)
if not current then return {'SKIP'} end
local d, presence, label = string.match(current, '^([^|]*)|([^|]*)|?(.*)$')
if d ~= device then return {'SKIP'} end
if presence ~= 'CONNECTED' and presence ~= 'BUFFERING' then return {'SKIP'} end

local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
if f[3] and tonumber(f[3]) and tonumber(f[3]) > now then return {'SKIP'} end

local member = d .. '|RECONNECTING|' .. (label or '')
redis.call('HSET', KEYS[2], uid, member)
return {'RECONNECTING', member, redis.call('HGET', KEYS[3], uid) or '', f[2] or ''}
