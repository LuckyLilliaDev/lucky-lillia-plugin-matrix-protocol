import { defineConfig } from 'vitest/config'

// A config of its own: without one, vitest takes the nearest parent project's config
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
  },
})
