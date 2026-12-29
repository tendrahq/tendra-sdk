import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url))

export default defineConfig({
  resolve: { alias: { '@gullypay/x402-sdk': here('./lib/x402-sdk/src/index.ts') } },
  test: { include: ['test/**/*.test.ts'], pool: 'threads', maxWorkers: 1 },
})
