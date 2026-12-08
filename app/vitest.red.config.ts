import { defineConfig } from 'vitest/config';

// Born-red tests (failing first, on purpose). Files end in .red.ts, which the
// default include (tests/**/*.test.{ts,tsx}) does not match, so no CI job runs
// them. Run by hand: npm run test:red. The build turns them green by renaming
// each *.red.ts to *.test.ts in the same PR as the code (a pure rename).
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/born-red/**/*.red.ts'],
  },
});
