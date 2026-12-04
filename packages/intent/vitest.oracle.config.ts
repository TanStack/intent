import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: 'intent-oracles',
    include: ['tests/**/*.oracle.ts'],
  },
})
