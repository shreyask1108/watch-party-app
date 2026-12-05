import { expect, test } from '@playwright/test';
import { closeAll, controls, joinParty, type Member } from '../lib/room';
import { BASE_URL, createParty, newUser } from '../lib/stack';

/**
 * Product AC-16: a host who logs in again sees each of their open parties
 * and can rejoin one or copy its link. The party service's my-parties test
 * covers the list itself; this covers signing in again, Rejoin and Copy.
 */
test('AC-16: a returning host sees their open parties, copies a link and rejoins', async ({ browser }) => {
  const host = await newUser('Host', { subscriber: true });
  const first = await createParty(host, 'angel-one');
  const second = await createParty(host, 'bipbop-16x9');
  const members: Member[] = [await joinParty(browser, host, first.inviteToken)];
  try {
    // Signed out: a new browser, signing in through the login form.
    const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await context.newPage();
    members.push({ user: host, context, page });
    await page.goto('/login');
    await page.getByLabel('Email').fill(host.email);
    await page.getByRole('button', { name: 'Continue' }).click();

    const open = page.locator('section', { has: page.getByRole('heading', { name: 'Your open parties' }) });
    const cards = open.getByRole('listitem');
    await expect(cards).toHaveCount(2);
    const card = cards.filter({ hasText: 'E2E bipbop-16x9' });
    await card.getByRole('button', { name: 'Copy invite link' }).click();
    await expect(card.getByRole('button', { name: 'Copied' })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${BASE_URL}/wp/${second.inviteToken}`);

    await card.getByRole('button', { name: 'Rejoin' }).click();
    await page.waitForURL(new RegExp(`/party/${second.partyId}$`));
    await expect(controls(page).getByRole('button', { name: /^Play/ })).toBeVisible();
  } finally {
    await closeAll(members);
  }
});
