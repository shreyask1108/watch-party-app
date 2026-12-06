import { expect, test } from '@playwright/test';
import { advancing, read } from '../lib/drift';
import { closeAll, hostPlay, joinParty, sendChat, type Member } from '../lib/room';
import { createParty, newUser, nonSubscriberGuest } from '../lib/stack';

/**
 * Product AC-11: a non-subscriber watches the full title without gating —
 * from the first frame to the last, never sent to an upsell. Product AC-14:
 * when the content finishes the party stays open with chat active. A
 * one-minute title keeps it short.
 */
test('AC-11/AC-14: a non-subscriber watches to the end; the party stays open with chat', async ({ browser }) => {
  test.setTimeout(5 * 60_000);
  const host = await newUser('Host', { subscriber: true });
  const party = await createParty(host, 'angel-one'); // 60s
  const hostMember = await joinParty(browser, host, party.inviteToken);
  const members: Member[] = [hostMember];
  try {
    const { user, deviceId } = await nonSubscriberGuest('Guest', party);
    const guest = await joinParty(browser, user, party.inviteToken, deviceId);
    members.push(guest);
    await expect(hostMember.page.getByLabel('Ready count')).toHaveText('2 of 2 ready', { timeout: 60_000 });
    await hostPlay(hostMember.page);

    // AC-11: the guest's video plays from the start to the end, in the room.
    const video = guest.page.locator('video.video');
    await expect.poll(async () => advancing(await read(guest.page))).toBe(true);
    const startedAt = (await read(guest.page)).positionMs;
    expect(startedAt, 'starts from the beginning').toBeLessThan(5_000);
    const durationMs = await video.evaluate((v: HTMLVideoElement) => v.duration * 1000);
    expect(durationMs).toBeGreaterThan(55_000);
    let furthest = startedAt;
    await expect
      .poll(
        async () => {
          furthest = Math.max(furthest, (await read(guest.page)).positionMs);
          if (furthest < durationMs - 3_000) {
            // No gate while it plays: still in the room, no subscribe prompt.
            expect(guest.page.url()).toMatch(new RegExp(`/party/${party.partyId}$`));
            expect(await guest.page.getByText(/subscribe/i).count()).toBe(0);
          }
          return furthest;
        },
        { timeout: 120_000, intervals: [1000] },
      )
      .toBeGreaterThanOrEqual(durationMs - 1_000);
    await expect(guest.page).toHaveURL(new RegExp(`/party/${party.partyId}$`));

    // AC-14: content ended, the party is still open and chat still works.
    for (const m of members) await expect(m.page.getByText("That's the end")).toBeVisible({ timeout: 30_000 });
    // Only now, after the last frame, a non-subscriber is offered a subscription (005 §8.7).
    await expect(guest.page.getByRole('button', { name: 'Subscribe' })).toBeVisible();
    await sendChat(guest.page, 'that was great');
    await expect(hostMember.page.getByRole('log', { name: 'Messages' })).toContainText('that was great');
    await sendChat(hostMember.page, 'agreed');
    await expect(guest.page.getByRole('log', { name: 'Messages' })).toContainText('agreed');
    await expect(hostMember.page).toHaveURL(new RegExp(`/party/${party.partyId}$`));
  } finally {
    await closeAll(members);
  }
});
