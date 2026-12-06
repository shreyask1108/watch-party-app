import { expect, test } from '@playwright/test';
import { allAdvancingFrom, DriftRecorder, progressing, read, SPREAD_LIMIT_MS, type Reading } from '../lib/drift';
import { closeAll, expectAdvancing, hostPlay, hostSeek, joinParty, type Member } from '../lib/room';
import { createParty, newUser } from '../lib/stack';

/**
 * Product AC-3 (002 §12 "AC-3 buffering"): a participant throttled to a stall
 * for 20s rejoins at the party's current position, not where they stalled
 * (001 §9). The throttle is Chrome's network emulation over CDP, on that one
 * participant's page only.
 */
const STALL_MS = 20_000;
const THROTTLED = { offline: false, latency: 0, downloadThroughput: 2 * 1024, uploadThroughput: 2 * 1024 };
const OPEN = { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };

test('AC-3: a participant stalled for 20s rejoins at the party position', async ({ browser }, info) => {
  test.setTimeout(5 * 60_000);
  const host = await newUser('Host', { subscriber: true });
  const party = await createParty(host, 'bipbop-16x9');
  const hostMember = await joinParty(browser, host, party.inviteToken);
  const members: Member[] = [hostMember];
  try {
    const steady = await joinParty(browser, await newUser('Steady', { subscriber: true }), party.inviteToken);
    const slow = await joinParty(browser, await newUser('Slow', { subscriber: true }), party.inviteToken);
    members.push(steady, slow);
    await expect(hostMember.page.getByLabel('Ready count')).toHaveText('3 of 3 ready', { timeout: 60_000 });
    await hostPlay(hostMember.page);
    await expectAdvancing(slow.page);

    // Throttle the slow participant, then move the party somewhere nobody has
    // buffered: the others fetch it and play on; the slow one stalls.
    const cdp = await slow.context.newCDPSession(slow.page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', THROTTLED);
    const target = 10 * 60_000;
    const others = new DriftRecorder([hostMember.page, steady.page]);
    const applied = await others.command('seek', () => hostSeek(hostMember.page, target), allAdvancingFrom(target));
    expect(applied.appliedAfterMs, 'unthrottled participants play on').toBeLessThan(10_000);

    // The throttled one takes the seek too (its socket still works), then
    // makes no progress for 20s while the others play on: a stall.
    await expect
      .poll(async () => (await read(slow.page)).positionMs, { timeout: 15_000, message: 'throttled participant applies the seek' })
      .toBeGreaterThanOrEqual(target - SPREAD_LIMIT_MS);
    const stall: Reading[] = [];
    const watchSlow = async () => {
      const end = Date.now() + STALL_MS;
      while (Date.now() < end) {
        stall.push(await read(slow.page));
        await slow.page.waitForTimeout(250);
      }
    };
    await Promise.all([others.watch(STALL_MS), watchSlow()]);
    const positions = stall.map((r) => r.positionMs);
    const progressMs = Math.max(...positions) - Math.min(...positions);
    await info.attach('stall.json', { body: JSON.stringify(stall, null, 2), contentType: 'application/json' });
    expect(progressMs, 'the throttled participant made no progress for 20s').toBeLessThan(1000);
    expect(others.summary().maxSpreadMs).toBeLessThanOrEqual(SPREAD_LIMIT_MS);

    await cdp.send('Network.emulateNetworkConditions', OPEN);
    // Rejoined: playing again. Recovery first jumps to the prefetch point and
    // waits there paused (001 §9 step 3); only the play after that counts.
    await expect.poll(() => progressing(slow.page, 1000), { timeout: 60_000, intervals: [0] }).toBe(true);
    const rec = new DriftRecorder(members.map((m) => m.page), 250);
    await rec.watch(10_000);
    const summary = { stalledAt: stall.at(-1)?.positionMs, ...rec.summary() };
    await info.attach('drift.json', { body: JSON.stringify(summary, null, 2), contentType: 'application/json' });
    console.log('AC-3 drift', JSON.stringify(summary));

    // The party moved on by at least the stall; so did the participant.
    const resumedAt = rec.samples[0]?.positions[2] ?? 0;
    expect(resumedAt - target, 'resumed at the party position, not where it stalled').toBeGreaterThan(STALL_MS);
    expect(rec.samples[0]?.spreadMs, 'resumed at the party position').toBeLessThanOrEqual(SPREAD_LIMIT_MS);
    expect(summary.maxSpreadMs).toBeLessThanOrEqual(SPREAD_LIMIT_MS);
  } finally {
    await closeAll(members);
  }
});
