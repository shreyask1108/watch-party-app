-- Release a sweeper lock only if this node holds it (002 §11 drain step 4).
-- KEYS[1] sweeper:{name}:lock  ARGV[1] this node's token
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
