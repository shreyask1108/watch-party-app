import { expect, test, type Page } from '@playwright/test';
import {
  APPLY_LIMIT_MS,
  PartyStates,
  pauseApplied,
  playApplied,
  seekSettled,
  SETTLE_LIMIT_MS,
  SPREAD_LIMIT_MS,
  SyncRecorder,
} from '../lib/sync';
import { closeAll, hostPause, hostPlay, hostSeek, joinParty, type Member } from '../lib/room';
import { createParty, newUser } from '../lib/stack';

/**
 * Product AC-1 (002 §12 "AC-1 sync"): with 5 participants, the measured
 * position spread stays ≤500ms for 10 minutes of playback including 3 pauses
 * and 2 seeks. It runs nightly (e2e-nightly.yml) and does not block merges
 * while plan 010's known guest seek stall is open. How AC-1 is
 * measured is 002 §12; what "in sync" means around a command is 001 §9
 * "Settling after a command".
 */
// Playwright's trace recording slows every call to the browser while five
// videos start, which delays the samples that close a command window. AC-1
// measures timing, so it runs untraced; drift.json is attached to every run.
test.use({ trace: 'off' });

const MIN = 60_000;
const PAUSE_MS = 10_000;

test('AC-1: five participants stay within 500ms through 10 minutes, 3 pauses and 2 seeks', async ({ browser }, info) => {
  test.setTimeout(16 * MIN);
  const states = new PartyStates();
  const watchSocket = (page: Page) => states.watch(page);
  const host = await newUser('Host', { subscriber: true });
  const party = await createParty(host, 'bipbop-16x9'); // 30-minute title
  const hostMember = await joinParty(browser, host, party.inviteToken, undefined, watchSocket);
  const members: Member[] = [hostMember];
  try {
    for (let i = 1; i <= 4; i++) {
      const guest = await newUser(`Guest ${i}`, { subscriber: true });
      members.push(await joinParty(browser, guest, party.inviteToken, undefined, watchSocket));
    }
    const hostPage = hostMember.page;
    await expect(hostPage.getByLabel('Ready count')).toHaveText('5 of 5 ready', { timeout: 60_000 });
    // The debug overlay shows each engine's own driftMs: a cross-check only (002 §12).
    for (const m of members) await m.page.getByRole('button', { name: 'Debug' }).click();

    const rec = new SyncRecorder(members.map((m) => m.page), states, hostPage);
    const play = () => rec.command('play', () => hostPlay(hostPage), playApplied, APPLY_LIMIT_MS);
    const pause = async () => {
      await rec.command('pause', () => hostPause(hostPage), pauseApplied, APPLY_LIMIT_MS);
      await rec.watch(PAUSE_MS);
      await play();
    };
    const seek = (ms: number) =>
      rec.command(`seek ${ms / MIN}:00`, () => hostSeek(hostPage, ms), seekSettled(ms), SETTLE_LIMIT_MS);

    // The summary is attached however the run ends, including a run stopped
    // as "measurement invalid" by the clock check (002 §12).
    const report = async () => {
      const summary = rec.summary();
      await info.attach('drift.json', { body: JSON.stringify(summary, null, 2), contentType: 'application/json' });
      console.log('AC-1 drift', JSON.stringify(summary));
      return summary;
    };
    try {
      // 10:30 of wall time; 10:00 of it playing.
      await play();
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
      rec.finish();
    } catch (e) {
      await report();
      throw e;
    }
    const summary = await report();

    expect(summary.windows.map((w) => w.label)).toEqual([
      'play', 'pause', 'play', 'seek 20:00', 'pause', 'play', 'seek 5:00', 'pause', 'play',
    ]);
    // 001 §9 rule 1: every command settles in time.
    for (const w of summary.windows) {
      expect(w.settledAfterMs, `"${w.label}" settled in time`).toBeLessThanOrEqual(w.limitMs);
    }
    // Drift is derived from captured STATE; without it rules 2 and 3 would pass vacuously.
    expect(summary.samplesWithoutState, 'samples with no captured STATE').toBe(0);
    // 001 §9 rule 2: no engine beyond 2000ms until it is in steady state.
    expect(summary.backstopHits, 'engines beyond the 2000ms backstop').toEqual([]);
    // 001 §9 rule 3: every steady-state excursion back inside within 1000 + 20·e ms.
    expect(summary.excursions.failed, 'steady-state excursions over their bound').toEqual([]);
    // ~4 samples a second for ten minutes outside the windows, none over the limit.
    expect(summary.samples).toBeGreaterThan(2000);
    expect(summary.maxSpreadMs, 'position spread across 5 participants').toBeLessThanOrEqual(SPREAD_LIMIT_MS);
  } finally {
    await closeAll(members);
  }
});
