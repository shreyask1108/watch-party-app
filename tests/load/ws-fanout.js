/**
 * k6 WebSocket load (plan 010, 000-architecture.md §12): 10K connections
 * across ~1K parties, steady host commands and chat. Reports chat fan-out
 * latency (send → received by every other member) and realtime memory per
 * connection. Run through `tests/load/run.sh`, which seeds first.
 *
 * Each VU holds `SOCKETS_PER_VU` sockets on k6's event loop, so 10K
 * connections need 100 VUs, not 10K. Every socket does what a real client
 * does: reconnect for a ticket (003 §5.3), open /ws, heartbeat every 5s
 * (002 §7.1). The host of each party sends a command every
 * `CMD_EVERY_MS`; every member chats every `CHAT_EVERY_MS` (under the
 * 5-per-10s limit, 002 §5). Chat text carries the sender's send time; every
 * receiver records now − that, on the same clock.
 */
import exec from 'k6/execution';
import http from 'k6/http';
import { SharedArray } from 'k6/data';
import { Counter, Gauge, Trend } from 'k6/metrics';
import { setInterval, setTimeout, clearInterval } from 'k6/timers';
import { WebSocket } from 'k6/websockets';

const PARTY = __ENV.PARTY_URL || 'http://party:8080';
const WS = __ENV.WS_URL || 'ws://realtime:8081/ws';
const METRICS = __ENV.METRICS_URL || 'http://realtime:8081/metrics';
const SOCKETS_PER_VU = Number(__ENV.SOCKETS_PER_VU || 100);
const RAMP_S = Number(__ENV.RAMP_S || 120);
const HOLD_S = Number(__ENV.HOLD_S || 180);
const CMD_EVERY_MS = Number(__ENV.CMD_EVERY_MS || 10000);
const CHAT_EVERY_MS = Number(__ENV.CHAT_EVERY_MS || 20000);
const HEARTBEAT_MS = 5000;

const members = new SharedArray('members', () => JSON.parse(open('./results/members.json')));
const VUS = Math.ceil(members.length / SOCKETS_PER_VU);

const fanout = new Trend('chat_fanout_ms', true);
const stateMsgs = new Counter('state_msgs_received');
const chatMsgs = new Counter('chat_msgs_received');
const opened = new Counter('ws_opened');
const failed = new Counter('ws_failed');
const closedEarly = new Counter('ws_closed_early');
const errors = new Counter('server_errors');
const rssPeak = new Gauge('realtime_rss_peak_bytes');
const heapPeak = new Gauge('realtime_heap_inuse_peak_bytes');
const connsPeak = new Gauge('realtime_connections_peak');

export const options = {
  setupTimeout: '60s',
  scenarios: {
    sockets: {
      executor: 'per-vu-iterations',
      vus: VUS,
      iterations: 1,
      maxDuration: `${RAMP_S + HOLD_S + 60}s`,
      exec: 'sockets',
    },
    memory: {
      executor: 'per-vu-iterations',
      vus: 1,
      iterations: 1,
      startTime: `${RAMP_S + Math.floor(HOLD_S / 2)}s`,
      exec: 'memory',
    },
  },
  summaryTrendStats: ['med', 'p(95)', 'p(99)', 'max'],
  // A report, not a gate (plan 010): the only threshold is that every socket opened.
  thresholds: { ws_failed: ['count==0'], ws_closed_early: ['count==0'] },
};

function scrape() {
  const body = http.get(METRICS).body;
  const read = (name) => {
    const m = new RegExp(`^${name} ([0-9.e+]+)$`, 'm').exec(body);
    return m ? Number(m[1]) : NaN;
  };
  return {
    rss: read('process_resident_memory_bytes'),
    heap: read('go_memstats_heap_inuse_bytes'),
    conns: read('realtime_connections'),
  };
}

export function setup() {
  const base = scrape();
  return { baseRss: base.rss, baseConns: base.conns };
}

export function memory() {
  const m = scrape();
  rssPeak.add(m.rss);
  heapPeak.add(m.heap);
  connsPeak.add(m.conns);
}

/** One VU: its slice of members, opened evenly across the ramp, held to the end. */
export function sockets() {
  // VU ids are numbered across scenarios; the iteration index is this
  // scenario's own, and each VU runs exactly one iteration.
  const first = exec.scenario.iterationInTest * SOCKETS_PER_VU;
  const mine = [];
  for (let i = first; i < Math.min(first + SOCKETS_PER_VU, members.length); i++) mine.push(i);
  const endAt = Date.now() + (RAMP_S + HOLD_S) * 1000;
  // Member order is interleaved by seat (seed.mjs), so index ≈ ramp position.
  for (const i of mine) {
    const delay = (i / members.length) * RAMP_S * 1000;
    setTimeout(() => connect(members[i], endAt), delay);
  }
}

function connect(member, endAt) {
  const res = http.post(
    `${PARTY}/v1/parties/${member.partyId}/reconnect`,
    JSON.stringify({ deviceId: member.deviceId, deviceLabel: 'k6', forceHandoff: false }),
    { headers: { 'content-type': 'application/json', authorization: `Bearer ${member.token}` } },
  );
  if (res.status !== 200) {
    failed.add(1, { stage: 'reconnect', status: String(res.status) });
    return;
  }
  const ws = new WebSocket(`${WS}?ticket=${encodeURIComponent(res.json('ticket'))}`);
  const timers = [];
  let clientSeq = 0;
  let playing = false;
  let closing = false;
  // A timer can fire after the socket closed (server close, or teardown).
  const send = (msg) => {
    if (ws.readyState === 1) ws.send(JSON.stringify(msg));
  };
  const every = (ms, fn) => {
    if (!closing) timers.push(setInterval(fn, ms));
  };

  ws.onopen = () => {
    opened.add(1);
    every(HEARTBEAT_MS, () => send({ type: 'HEARTBEAT', positionMs: 0, state: 'PLAYING', bufferAheadMs: 10000 }));
    // Spread each party's traffic across the interval rather than in lockstep.
    const jitter = Math.random();
    setTimeout(() => {
      every(CHAT_EVERY_MS, () =>
        send({ type: 'CHAT', clientMsgId: `k6-${member.userId}-${Date.now()}`, text: `t=${Date.now()}` }),
      );
    }, jitter * CHAT_EVERY_MS);
    if (member.host) {
      setTimeout(() => {
        every(CMD_EVERY_MS, () => {
          playing = !playing;
          send({ type: 'CMD', action: playing ? 'PLAY' : 'PAUSE', clientSeq: clientSeq++ });
        });
      }, jitter * CMD_EVERY_MS);
    }
    setTimeout(() => {
      closing = true;
      timers.forEach(clearInterval);
      ws.close();
    }, Math.max(0, endAt - Date.now()));
  };

  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'STATE') {
      stateMsgs.add(1);
    } else if (msg.type === 'CHAT') {
      chatMsgs.add(1);
      if (msg.userId !== member.userId && msg.text.startsWith('t=')) fanout.add(Date.now() - Number(msg.text.slice(2)));
    } else if (msg.type === 'ERROR') {
      errors.add(1, { code: msg.code });
    }
  };

  ws.onerror = () => failed.add(1, { stage: 'socket' });
  ws.onclose = (e) => {
    if (!closing) closedEarly.add(1, { code: String(e.code) });
    closing = true;
    timers.forEach(clearInterval);
  };
}

export function handleSummary(data) {
  const v = (name, stat) => data.metrics[name]?.values?.[stat];
  const baseline = data.setup_data?.baseRss;
  const peak = v('realtime_rss_peak_bytes', 'value');
  const conns = v('realtime_connections_peak', 'value') - (data.setup_data?.baseConns ?? 0);
  const report = {
    members: members.length,
    connectionsAtPeak: conns,
    durationS: Math.round(data.state.testRunDurationMs / 1000),
    opened: v('ws_opened', 'count'),
    failed: v('ws_failed', 'count') ?? 0,
    closedEarly: v('ws_closed_early', 'count') ?? 0,
    serverErrors: v('server_errors', 'count') ?? 0,
    chatReceived: v('chat_msgs_received', 'count'),
    stateReceived: v('state_msgs_received', 'count'),
    chatFanoutMs: {
      p50: v('chat_fanout_ms', 'med'),
      p95: v('chat_fanout_ms', 'p(95)'),
      p99: v('chat_fanout_ms', 'p(99)'),
      max: v('chat_fanout_ms', 'max'),
    },
    realtimeRssBytes: { baseline, peak },
    realtimeHeapInuseBytesAtPeak: v('realtime_heap_inuse_peak_bytes', 'value'),
    bytesPerConnection: conns ? Math.round((peak - baseline) / conns) : null,
  };
  return {
    stdout: `${JSON.stringify(report, null, 2)}\n`,
    './results/summary.json': JSON.stringify(report, null, 2),
  };
}
