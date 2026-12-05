import { defineConfig } from '@playwright/test';

/**
 * E2E against the docker-compose stack (002 §12, plan 010). Start it first:
 * `docker compose -f infra/docker-compose.yml up --build --wait`.
 *
 * Real video is decoded, so the default browser is Google Chrome (H.264/AAC);
 * Playwright's bundled Chromium lacks those codecs. Every party has its own
 * fresh host, so tests run in parallel without sharing state.
 */
export default defineConfig({
  testDir: './specs',
  timeout: 20 * 60_000,
  expect: { timeout: 30_000 },
  fullyParallel: true,
  workers: Number(process.env.E2E_WORKERS ?? 2),
  retries: 0,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:5173',
    channel: process.env.E2E_CHANNEL ?? 'chrome',
    headless: true,
    viewport: { width: 960, height: 600 },
    trace: 'retain-on-failure',
    launchOptions: {
      args: [
        '--autoplay-policy=no-user-gesture-required',
        // Every context is a participant watching; none is a background tab.
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
      ],
    },
  },
});
