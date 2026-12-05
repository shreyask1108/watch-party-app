/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  // The party API is same-origin under /v1 (nginx does the same in the image),
  // so the browser never makes a cross-origin call. Internal routes aren't proxied.
  // Chat history lives on realtime (002 §5) and admin metrics on analytics
  // (004 §8.4); both listed before /v1 so they win.
  server: {
    port: 5173,
    proxy: {
      '^/v1/parties/[0-9]+/chat$': 'http://localhost:8081',
      '/v1/admin': 'http://localhost:8082',
      '/v1': 'http://localhost:8080',
    },
  },
  test: {
    environment: 'jsdom',
    coverage: {
      provider: 'v8',
      // Plan 002: ≥90% on the sync engine; the hls.js adapter is covered by E2E.
      include: ['src/sync/**/*.ts'],
      exclude: ['src/sync/HlsPlayerAdapter.ts', 'src/sync/__tests__/**'],
      thresholds: { lines: 90, statements: 90, functions: 90, branches: 90 },
    },
  },
});
