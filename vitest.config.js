import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.js'],
    environment: 'node',
    // Several tests simulate 10 minutes of a real network: 2–4 s here, but
    // about 2.5× slower on GitHub's Windows runners.
    testTimeout: 30000,
  },
});
