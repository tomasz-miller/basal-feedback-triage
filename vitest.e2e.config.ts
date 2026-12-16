import { defineConfig } from 'vitest/config'

// End-to-end suite: needs the stack from `BASAL_MODE=mock docker compose up -d --build` (see test/e2e/pipeline.e2e.ts).
// Kept out of `npm test` (vitest.config.ts only includes *.spec.ts); run it with `npm run test:e2e`.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/e2e/**/*.e2e.ts'],
    testTimeout: 180_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
})
