import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// The sync engine is framework-agnostic and time-injected (spec 001 §1):
// no React, no DOM, no wall clock, no real timers. Only the hls.js adapter
// touches the DOM; only SystemClock (clock.ts, with inline disables)
// touches real time.
const syncRestrictedGlobals = [
  'window', 'document', 'navigator', 'location', 'HTMLVideoElement',
  'HTMLMediaElement', 'Date', 'performance', 'setTimeout', 'clearTimeout',
  'setInterval', 'clearInterval', 'requestAnimationFrame', 'queueMicrotask',
  'globalThis', 'self',
].map((name) => ({ name, message: 'Sync engine code must not use the DOM or real time; inject a Clock/Scheduler or go through PlayerPort.' }));

export default tseslint.config(
  { ignores: ['dist/', 'coverage/'] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  reactHooks.configs.flat.recommended,
  { languageOptions: { globals: globals.browser } },
  {
    files: ['src/sync/**/*.ts'],
    ignores: ['src/sync/HlsPlayerAdapter.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [{
          group: ['react', 'react-*', 'react/*', 'hls.js', '@testing-library/*'],
          message: 'Sync engine code must not depend on React or the DOM (spec 001 §1).',
        }],
      }],
      'no-restricted-globals': ['error', ...syncRestrictedGlobals],
    },
  },
);
