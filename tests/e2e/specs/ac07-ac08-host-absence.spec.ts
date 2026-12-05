import { expect, test } from '@playwright/test';
import { allAdvancing, allPaused, APPLY_LIMIT_MS, DriftRecorder, SPREAD_LIMIT_MS } from '../lib/drift';
import { closeAll, controls, expectAdvancing, hostPause, hostPlay, joinParty, type Member } from '../lib/room';
import { createParty, newUser } from '../lib/stack';

/**
 * Product AC-7 and AC-8 (002 §12 "AC-7/AC-8 host absence"): the host closes
 * the tab; everyone sees a countdown while the video keeps advancing; the
 * host reopens the party and has control again. Expiry ending the party
 * takes 5 minutes and is covered with fake time by the realtime service's
 * grace-expiry test (see tests/README.md).
 */
const GRACE_WATCH_MS = 20_000;

test('AC-7/AC-8: host away shows a countdown, playback continues, return restores control', async ({ browser }, info) => {
  test.setTimeout(5 * 60_000);
  const host = await newUser('Hostess', { subscriber: true });
  const party = await createParty(host, 'bipbop-16x9');
  const hostMember = await joinParty(browser, host, party.inviteToken);
  const members: Member[] = [hostMember];
  try {
    for (let i = 1; i <= 2; i++) {
      members.push(await joinParty(browser, await newUser(`Guest ${i}`, { subscriber: true }), party.inviteToken));
    }
    const guests = members.slice(1);
    await expect(hostMember.page.getByLabel('Ready count')).toHaveText('3 of 3 ready', { timeout: 60_000 });
    await hostPlay(hostMember.page);
    await expectAdvancing(hostMember.page);

    // The host's tab goes away; the context (their device) stays.
    await hostMember.page.close();
    for (const g of guests) {
      const banner = g.page.getByRole('status', { name: 'Host away' });
      await expect(banner).toContainText('Hostess lost connection. Playback continues');
      await expect(banner).toContainText(/the party ends in [45]:\d\d/);
    }
    const countdown = async () => {
      const text = (await guests[0]?.page.getByRole('status', { name: 'Host away' }).textContent()) ?? '';
      const [, m, s] = /ends in (\d+):(\d\d)/.exec(text) ?? [];
      return Number(m) * 60 + Number(s);
    };
    const before = await countdown();

    // AC-8: through the grace window the guests keep playing, in sync, never paused.
    const rec = new DriftRecorder(guests.map((g) => g.page));
    await rec.watch(GRACE_WATCH_MS);
    const first = rec.samples[0];
    const last = rec.samples.at(-1);
    const advanced = (last?.positions[0] ?? 0) - (first?.positions[0] ?? 0);
    const elapsed = (last?.at ?? 0) - (first?.at ?? 0);
    expect(advanced, 'video advanced with the clock during grace').toBeGreaterThan(elapsed - SPREAD_LIMIT_MS);
    expect(rec.summary().maxSpreadMs).toBeLessThanOrEqual(SPREAD_LIMIT_MS);
    expect(before - (await countdown()), 'the countdown runs').toBeGreaterThanOrEqual(GRACE_WATCH_MS / 1000 - 2);

    // AC-7: the host is back within 5 minutes, reconnecting by party id.
    const back = await hostMember.context.newPage();
    await back.goto(`/party/${party.partyId}`);
    await expect(controls(back).getByRole('button', { name: 'Pause' })).toBeVisible();
    for (const g of guests) await expect(g.page.getByRole('status', { name: 'Host away' })).toBeHidden();

    // ...and control is theirs: pause and play reach everyone.
    const all = new DriftRecorder([back, ...guests.map((g) => g.page)]);
    const paused = await all.command('pause', () => hostPause(back), allPaused);
    const resumed = await all.command('play', () => hostPlay(back), allAdvancing);
    const summary = { countdownStartS: before, ...rec.summary(), afterReturn: all.summary() };
    await info.attach('host-absence.json', { body: JSON.stringify(summary, null, 2), contentType: 'application/json' });
    console.log('AC-7/8', JSON.stringify(summary));
    expect(paused.appliedAfterMs).toBeLessThanOrEqual(APPLY_LIMIT_MS);
    expect(resumed.appliedAfterMs).toBeLessThanOrEqual(APPLY_LIMIT_MS);
    members.push({ ...hostMember, page: back });
  } finally {
    await closeAll(members);
  }
});
