#!/usr/bin/env node
/**
 * Seeds the load test (plan 010) through the party service's public API, the
 * way real users would: fresh subscribed accounts, one party per host (a host
 * may hold 3 open), and every other seat claimed with the invite. Writes
 * `results/members.json`: one entry per WebSocket the k6 script opens.
 *
 *   node tests/load/seed.mjs --parties 1000 --size 10 [--base http://localhost:8080]
 *
 * Every account is a subscriber, so none falls in the invite holdout
 * (003 §5 step 4a). Run against a throwaway local stack: it leaves ~10K
 * accounts behind (`docker compose down -v` clears them).
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    parties: { type: 'string', default: '1000' },
    size: { type: 'string', default: '10' },
    base: { type: 'string', default: 'http://localhost:8080' },
    concurrency: { type: 'string', default: '64' },
  },
});
const PARTIES = Number(values.parties);
const SIZE = Number(values.size);
const BASE = values.base;
const CONCURRENCY = Number(values.concurrency);
const CONTENT = 'bipbop-16x9'; // 30 minutes: never ends during a run

async function call(path, { token, body, headers = {} } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${BASE}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: JSON.stringify(body ?? {}),
    });
    if (res.ok) return res.json();
    if (res.status >= 500 && attempt < 5) {
      await new Promise((r) => setTimeout(r, 200 * 2 ** attempt));
      continue;
    }
    throw new Error(`POST ${path} → ${res.status} ${await res.text()}`);
  }
}

async function subscriber(name) {
  const s = await call('/v1/auth/register', {
    body: { email: `load-${randomUUID()}@example.test`, displayName: name },
  });
  await call('/v1/me/subscription', { token: s.token });
  return s;
}

/** Runs `fn` over `items`, `CONCURRENCY` at a time. */
async function pool(items, fn) {
  const out = new Array(items.length);
  let next = 0;
  let done = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
        if (++done % 500 === 0) process.stderr.write(`  ${done}/${items.length}\n`);
      }
    }),
  );
  return out;
}

async function seedParty(p) {
  const host = await subscriber(`Load host ${p}`);
  const created = await call('/v1/parties', {
    token: host.token,
    headers: { 'Idempotency-Key': randomUUID() },
    body: { capacity: Math.max(SIZE, 2), contentId: CONTENT, title: `Load ${p}` },
  });
  const inviteToken = new URL(created.inviteUrl).pathname.split('/').pop();
  const members = [];
  for (let m = 0; m < SIZE; m++) {
    const user = m === 0 ? host : await subscriber(`Load ${p}-${m}`);
    const deviceId = `load${p}d${m}`;
    await call(`/v1/parties/${created.partyId}/join`, {
      token: user.token,
      body: { inviteToken, deviceId, deviceLabel: 'k6', forceHandoff: false },
    });
    members.push({ partyId: created.partyId, token: user.token, userId: user.userId, deviceId, host: m === 0 });
  }
  return members;
}

const started = Date.now();
process.stderr.write(`Seeding ${PARTIES} parties × ${SIZE} through ${BASE}\n`);
const parties = await pool(
  Array.from({ length: PARTIES }, (_, p) => p),
  seedParty,
);
// Interleave so the k6 ramp fills every party evenly rather than one at a time.
const members = [];
for (let m = 0; m < SIZE; m++) for (const party of parties) members.push(party[m]);

const out = join(dirname(fileURLToPath(import.meta.url)), 'results', 'members.json');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(members));
process.stderr.write(`Wrote ${members.length} members to ${out} in ${Math.round((Date.now() - started) / 1000)}s\n`);
