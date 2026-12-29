import { defineConfig } from 'tsup'

const external = ['viem', '@solana/web3.js', '@solana/spl-token']

export default defineConfig([
  {
    entry: { index: 'src/index.ts', wallet: 'src/wallet.ts', solana: 'src/solana.ts' },
    format: ['esm', 'cjs'],
    dts: true,
    clean: false, // scripts/stage-src.mjs empties dist first: with two configs, tsup's clean could delete the other config's output
    sourcemap: false,
    target: 'es2022',
    treeshake: true,
    external,
    tsconfig: 'tsconfig.json', // one config for the sibling sources too (theirs extend a pnpm-only package)
  },
  {
    entry: { 'mcp-server': 'src/mcp-server.ts' },
    format: ['esm'],
    dts: true, // an empty module type, so `import '@tendra/pay/mcp-server'` type-checks
    banner: { js: '#!/usr/bin/env node' },
    sourcemap: false,
    clean: false,
    target: 'es2022',
    external,
    tsconfig: 'tsconfig.json',
  },
])
