import { expect, test } from '@playwright/test';
import {
  allAdvancing,
  allAdvancingFrom,
  allPaused,
  APPLY_LIMIT_MS,
  DriftRecorder,
  SPREAD_LIMIT_MS,
} from '../lib/drift';
import { closeAll, hostPause, hostPlay, hostSeek, joinParty, type Member } from '../lib/room';
import { createParty, newUser } from '../lib/stack';

/**
 * Product AC-1 (002 §12 "AC-1 sync"): with 5 participants, the measured
 * position spread stays ≤500ms for 10 minutes of playback including 3 pauses
 * and 2 seeks. The drift assertion here gates merges to main.
 */
const MIN = 60_000;
const PAUSE_MS = 10_000;

test('AC-1: five participants stay within 500ms through 10 minutes, 3 pauses and 2 seeks', async ({ browser }, info) => {
  test.setTimeout(16 * MIN);
  const host = await newUser('Host', { subscriber: true });
  const party = await createParty(host, 'bipbop-16x9'); // 30-minute title
  const hostMember = await joinParty(browser, host, party.inviteToken);
  const members: Member[] = [hostMember];
  try {
    for (let i = 1; i <= 4; i++) {
      members.push(await joinParty(browser, await newUser(`Guest ${i}`, { subscriber: true }), party.inviteToken));
    }
    const hostPage = hostMember.page;
    await expect(hostPage.getByLabel('Ready count')).toHaveText('5 of 5 ready', { timeout: 60_000 });

    const rec = new DriftRecorder(members.map((m) => m.page));
    const pause = async () => {
      await rec.command('pause', () => hostPause(hostPage), allPaused);
      await rec.watch(PAUSE_MS);
      await rec.command('play', () => hostPlay(hostPage), allAdvancing);
    };
    const seek = (ms: number) => rec.command(`seek ${ms / MIN}:00`, () => hostSeek(hostPage, ms), allAdvancingFrom(ms));

    // 10:30 of wall time; 10:00 of it playing.
    await rec.command('play', () => hostPlay(hostPage), allAdvancing);
    await rec.watch(1.25 * MIN);
    await pause();
    await rec.watch(1.25 * MIN);
    await seek(20 * MIN);
    await rec.watch(1.5 * MIN);
    await pause();
    await rec.watch(1.25 * MIN);
    await seek(5 * MIN);
    await rec.watch(1.5 * MIN);
    await pause();
    await rec.watch(3.25 * MIN);

    const summary = rec.summary();
    await info.attach('drift.json', { body: JSON.stringify(summary, null, 2), contentType: 'application/json' });
    console.log('AC-1 drift', JSON.stringify(summary));

    expect(summary.windows.map((w) => w.label)).toEqual([
      'play', 'pause', 'play', 'seek 20:00', 'pause', 'play', 'seek 5:00', 'pause', 'play',
    ]);
    for (const w of summary.windows) {
      expect(w.appliedAfterMs, `every context applied "${w.label}"`).toBeLessThanOrEqual(APPLY_LIMIT_MS);
    }
    // ~1 sample a second for ten minutes, none of them over the limit.
    expect(summary.samples).toBeGreaterThan(500);
    expect(summary.maxSpreadMs, 'position spread across 5 participants').toBeLessThanOrEqual(SPREAD_LIMIT_MS);
  } finally {
    await closeAll(members);
  }
});
