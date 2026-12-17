import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['node_modules/', 'dist/', 'out/', 'coverage/'] },
  js.configs.recommended,
  {
    files: ['**/*.js'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
  },
  {
    files: ['src/main/**/*.js', 'eslint.config.js', 'vitest.config.js', 'test/**/*.js'],
    languageOptions: { globals: { ...globals.node } },
  },
  {
    files: ['src/preload/**/*.cjs'],
    languageOptions: { sourceType: 'commonjs', globals: { ...globals.node } },
  },
  {
    files: ['src/renderer/**/*.js'],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    files: ['src/renderer/sim-worker.js'],
    languageOptions: { globals: { ...globals.worker } },
  },
  {
    // The simulation core must run in plain Node and in a Web Worker:
    // no Electron, no Node built-ins, no DOM.
    files: ['src/sim/**/*.js', 'src/shared/**/*.js'],
    languageOptions: { globals: { ...globals['shared-node-browser'] } },
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: ['electron', 'electron/*'], message: 'sim/ and shared/ must not depend on Electron.' },
          { group: ['node:*', 'fs', 'path', 'os', 'child_process'], message: 'sim/ and shared/ must run in a Web Worker: no Node built-ins.' },
        ],
      }],
      'no-restricted-globals': ['error', 'window', 'document', 'process', 'require'],
    },
  },
];
