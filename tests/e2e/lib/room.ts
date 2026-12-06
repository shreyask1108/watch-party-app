import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { progressing } from './drift';
import type { User } from './stack';

/**
 * One participant: their own browser context (own storage, own device id),
 * signed in and joined through the invite page like a real user (005 §6).
 */
export interface Member {
  user: User;
  context: BrowserContext;
  page: Page;
}

/**
 * A context signed in as `user`. The web app keeps its session token and
 * device id under these keys (apps/web store/auth.ts, party/device.ts).
 */
export async function signIn(browser: Browser, user: User, deviceId?: string): Promise<BrowserContext> {
  const context = await browser.newContext();
  await context.addInitScript(
    ([token, device]) => {
      try {
        window.localStorage.setItem('wp.token', token);
        if (device) window.localStorage.setItem('wp.deviceId', device);
      } catch {
        // about:blank has no storage; the app's own pages do.
      }
    },
    [user.token, deviceId ?? ''] as const,
  );
  return context;
}

export async function joinParty(
  browser: Browser,
  user: User,
  inviteToken: string,
  deviceId?: string,
  /** Runs on the new page before it loads, e.g. to watch its WebSocket. */
  beforeEnter?: (page: Page) => void,
): Promise<Member> {
  const context = await signIn(browser, user, deviceId);
  const page = await context.newPage();
  await throttleCpu(page);
  beforeEnter?.(page);
  await enterRoom(page, inviteToken);
  return { user, context, page };
}

/**
 * `E2E_CPU_THROTTLE=4` slows each participant's CPU fourfold (Chrome's
 * DevTools CPU throttling), to approximate a loaded CI runner on a fast
 * machine. Off by default.
 */
async function throttleCpu(page: Page): Promise<void> {
  const rate = Number(process.env.E2E_CPU_THROTTLE ?? 1);
  if (rate <= 1) return;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate });
}

/** Invite page with `?join=1` joins straight away, then lands in the room. */
export async function enterRoom(page: Page, inviteToken: string): Promise<void> {
  await page.goto(`/wp/${inviteToken}?join=1`);
  await page.waitForURL(/\/party\/\d+/);
  await expect(page.locator('video.video')).toBeAttached();
}

export function controls(page: Page) {
  return page.getByRole('group', { name: 'Playback controls' });
}

/** Host taps Play (`Play for everyone` from READY) and the party is PLAYING. */
export async function hostPlay(host: Page): Promise<void> {
  await controls(host).getByRole('button', { name: /^Play/ }).click();
  await expect(controls(host).getByRole('button', { name: 'Pause' })).toBeVisible();
}

export async function hostPause(host: Page): Promise<void> {
  await controls(host).getByRole('button', { name: 'Pause' }).click();
  await expect(controls(host).getByRole('button', { name: 'Play' })).toBeVisible();
}

/**
 * Drags the seek bar to `ms` and releases it: the bar is debounced and sends
 * SEEK on release (001 §11). A range input can't be typed into, so the drag
 * is the input event a real drag fires, then the pointer release.
 */
export async function hostSeek(host: Page, ms: number): Promise<void> {
  const bar = controls(host).getByRole('slider', { name: 'Seek' });
  await expect(bar).toBeEnabled();
  await bar.evaluate((el, value) => {
    const input = el as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setValue?.call(input, String(value));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, ms);
  // React re-renders with the dragged value before the release commits it.
  await expect(bar).toHaveValue(String(ms));
  await bar.dispatchEvent('pointerup');
}

/** The local media position in ms. */
export async function positionMs(page: Page): Promise<number> {
  return page.locator('video.video').evaluate((v: HTMLVideoElement) => v.currentTime * 1000);
}

/** Resolves once the local video's position is actually moving (decoded frames, not just loaded). */
export async function expectAdvancing(page: Page): Promise<void> {
  await expect
    .poll(() => progressing(page, 1000), { timeout: 30_000, intervals: [0], message: 'video position advances while playing' })
    .toBe(true);
}

export async function sendChat(page: Page, text: string): Promise<void> {
  const box = page.getByRole('textbox', { name: 'Message' });
  await box.fill(text);
  await box.press('Enter');
}

export async function closeAll(members: Member[]): Promise<void> {
  await Promise.all(members.map((m) => m.context.close().catch(() => undefined)));
}
