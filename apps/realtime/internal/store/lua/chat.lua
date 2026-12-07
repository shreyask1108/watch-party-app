-- Chat steps 1 (re-check), 4, 6, 7 (specs/technical/002-realtime-service.md §5),
-- atomically on one party's slot, so the list order is the publish order.
-- KEYS[1] party:{pid}:profiles  KEYS[2] chat:dedup:{pid}:{clientMsgId}
-- KEYS[3] party:{pid}:chat  KEYS[4] party:{pid}:members  KEYS[5] party:{pid}:state
-- ARGV[1] user_id  ARGV[2] message JSON  ARGV[3] envelope JSON  ARGV[4] channel
-- ARGV[5] party TTL seconds  ARGV[6] list cap
-- Returns 'OK', 'PARTY_ENDED', 'NOT_MEMBER', 'MUTED', or 'DUPLICATE'.
-- Step 0: an ended (or expired) party takes no chat, so nothing written
-- after the end can extend the 1h expiry end_party.lua set (plan 012).
-- A socket whose seat is gone (left, kicked) can't post.
local status = redis.call('HGET', KEYS[5], 'status')
if not status or status == 'ENDED' then return 'PARTY_ENDED' end
if redis.call('HEXISTS', KEYS[4], ARGV[1]) == 0 then return 'NOT_MEMBER' end
local raw = redis.call('HGET', KEYS[1], ARGV[1])
if raw and cjson.decode(raw).muted == true then return 'MUTED' end
if not redis.call('SET', KEYS[2], '1', 'NX', 'EX', 300) then return 'DUPLICATE' end
redis.call('RPUSH', KEYS[3], ARGV[2])
redis.call('LTRIM', KEYS[3], -tonumber(ARGV[6]), -1)
redis.call('EXPIRE', KEYS[3], ARGV[5])
redis.call('PUBLISH', ARGV[4], ARGV[3])
return 'OK'
