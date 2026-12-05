import { expect, test, type Page } from '@playwright/test';
import { closeAll, expectAdvancing, hostPlay, joinParty, type Member } from '../lib/room';
import { createParty, newUser } from '../lib/stack';

/**
 * Product AC-4 (002 §12 "AC-4 chat latency"): a chat message is visible to
 * all participants within 500ms at p95. Five participants each send in turn;
 * every other participant's page records when the message appears in its
 * log, against the moment the sender pressed Enter. One clock serves every
 * context, since they run on one machine.
 */
const PER_SENDER = 8;
// One message every 500ms across five senders: 4 per sender per 10s, under
// the 5-per-10s chat limit (002 §5).
const GAP_MS = 500;

test('AC-4: chat reaches every participant within 500ms at p95', async ({ browser }, info) => {
  test.setTimeout(5 * 60_000);
  const host = await newUser('Host', { subscriber: true });
  const party = await createParty(host, 'bipbop-16x9');
  const hostMember = await joinParty(browser, host, party.inviteToken);
  const members: Member[] = [hostMember];
  try {
    for (let i = 1; i <= 4; i++) {
      members.push(await joinParty(browser, await newUser(`Guest ${i}`, { subscriber: true }), party.inviteToken));
    }
    await expect(hostMember.page.getByLabel('Ready count')).toHaveText('5 of 5 ready', { timeout: 60_000 });
    await hostPlay(hostMember.page);
    await expectAdvancing(hostMember.page);
    await Promise.all(members.map((m) => observeChat(m.page)));

    const sent: { text: string; from: number; at: number }[] = [];
    for (let round = 0; round < PER_SENDER; round++) {
      for (const [from, m] of members.entries()) {
        const text = `ac4 ${round}-${from} ${Math.random().toString(36).slice(2, 8)}`;
        const box = m.page.getByRole('textbox', { name: 'Message' });
        await box.fill(text);
        const at = await now(m.page);
        await box.press('Enter');
        sent.push({ text, from, at });
        await m.page.waitForTimeout(GAP_MS);
      }
    }

    // Every message reaches every page, then latencies are read back.
    const seen = await Promise.all(
      members.map(async (m) => {
        await expect
          .poll(() => m.page.evaluate(() => window.__chatSeen.size), { timeout: 15_000 })
          .toBeGreaterThanOrEqual(sent.filter((s) => members[s.from] !== m).length);
        return new Map(await m.page.evaluate(() => [...window.__chatSeen.entries()]));
      }),
    );
    const latencies: number[] = [];
    for (const s of sent) {
      seen.forEach((map, to) => {
        if (to === s.from) return; // the sender's own copy shows at once
        const at = map.get(s.text);
        expect(at, `"${s.text}" reached participant ${to}`).toBeDefined();
        latencies.push((at ?? Infinity) - s.at);
      });
    }
    latencies.sort((a, b) => a - b);
    const pct = (p: number) => Math.round(latencies[Math.ceil(p * latencies.length) - 1] ?? Infinity);
    const summary = { deliveries: latencies.length, p50Ms: pct(0.5), p95Ms: pct(0.95), maxMs: pct(1) };
    await info.attach('chat-latency.json', { body: JSON.stringify(summary, null, 2), contentType: 'application/json' });
    console.log('AC-4 chat latency', JSON.stringify(summary));

    expect(latencies).toHaveLength(PER_SENDER * members.length * (members.length - 1));
    expect(summary.p95Ms, 'p95 send → visible').toBeLessThanOrEqual(500);
  } finally {
    await closeAll(members);
  }
});

declare global {
  interface Window {
    __chatSeen: Map<string, number>;
  }
}

function now(page: Page): Promise<number> {
  return page.evaluate(() => performance.timeOrigin + performance.now());
}

/** Records when each confirmed (not pending) message first shows in the log. */
async function observeChat(page: Page): Promise<void> {
  await page.getByRole('log', { name: 'Messages' }).evaluate((log) => {
    window.__chatSeen = new Map();
    const scan = () => {
      const at = performance.timeOrigin + performance.now();
      for (const el of log.querySelectorAll('.chat-msg:not(.pending) .chat-text')) {
        const text = el.textContent ?? '';
        if (!window.__chatSeen.has(text)) window.__chatSeen.set(text, at);
      }
    };
    new MutationObserver(scan).observe(log, { childList: true, subtree: true, characterData: true });
    scan();
  });
}
