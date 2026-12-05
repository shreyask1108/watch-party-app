/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: { port: 5173 },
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
