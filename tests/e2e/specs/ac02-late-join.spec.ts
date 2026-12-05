import { expect, test } from '@playwright/test';
import { advancing, DriftRecorder, read, SPREAD_LIMIT_MS } from '../lib/drift';
import { closeAll, expectAdvancing, hostPlay, joinParty, type Member } from '../lib/room';
import { createParty, newUser } from '../lib/stack';

/**
 * Product AC-2 (002 §12 "AC-2 late join"): a participant joining 15 minutes
 * into a party begins within 500ms of the others. The party really plays
 * for 15 minutes first, so the joiner derives its position from an anchor
 * set 15 minutes earlier (001 §5, §8).
 */
const MIN = 60_000;

test('AC-2: a participant joining 15 minutes in begins within 500ms of the others', async ({ browser }, info) => {
  test.setTimeout(22 * MIN);
  const host = await newUser('Host', { subscriber: true });
  const party = await createParty(host, 'bipbop-16x9'); // 30-minute title
  const hostMember = await joinParty(browser, host, party.inviteToken);
  const members: Member[] = [hostMember];
  try {
    members.push(await joinParty(browser, await newUser('Early', { subscriber: true }), party.inviteToken));
    await expect(hostMember.page.getByLabel('Ready count')).toHaveText('2 of 2 ready', { timeout: 60_000 });
    await hostPlay(hostMember.page);
    await expectAdvancing(hostMember.page);

    await hostMember.page.waitForTimeout(15 * MIN);
    const late = await joinParty(browser, await newUser('Late', { subscriber: true }), party.inviteToken);
    members.push(late);

    // The moment the late joiner's video starts advancing, it is in sync.
    await expect.poll(async () => advancing(await read(late.page)), { timeout: 60_000, intervals: [50] }).toBe(true);
    const rec = new DriftRecorder(members.map((m) => m.page), 250);
    await rec.watch(30_000);
    const summary = rec.summary();
    await info.attach('drift.json', { body: JSON.stringify(summary, null, 2), contentType: 'application/json' });
    console.log('AC-2 drift', JSON.stringify(summary));

    const first = rec.samples[0];
    expect(first?.positions[2], 'late joiner starts past 15:00').toBeGreaterThan(15 * MIN);
    expect(first?.spreadMs, 'spread when the late joiner begins').toBeLessThanOrEqual(SPREAD_LIMIT_MS);
    expect(summary.maxSpreadMs, 'spread for the 30s after joining').toBeLessThanOrEqual(SPREAD_LIMIT_MS);
  } finally {
    await closeAll(members);
  }
});
