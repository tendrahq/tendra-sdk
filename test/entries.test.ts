// /wallet + /solana together expose everything packages/wallet-sdk exports, and /wallet never loads the Solana packages
// (an EVM-only app installs viem and nothing else).
import { readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import * as wallet from '../dist/wallet.js'
import * as solana from '../dist/solana.js'

const dist = new URL('../dist/', import.meta.url)

describe('entries', () => {
  it('every runtime export of the staged wallet-sdk is in /wallet or /solana', () => {
    const src = readFileSync(new URL('../lib/wallet-sdk/src/index.ts', import.meta.url), 'utf8')
    const names = [...src.matchAll(/export \{([^}]*)\}/g)].flatMap((m) => m[1]!.split(',').map((s) => s.trim()).filter(Boolean))
    expect(names.length).toBeGreaterThan(30)
    const missing = names.filter((n) => !(n in wallet) && !(n in solana))
    expect(missing).toEqual([])
  })

  it('/wallet and the root entry never import @solana/*', () => {
    const files = readdirSync(dist).filter((f) => /^(index|wallet|chunk-[\w-]+)\.(c?js)$/.test(f))
    for (const f of files) expect(readFileSync(new URL(f, dist), 'utf8'), f).not.toMatch(/@solana\//)
    expect(readFileSync(new URL('solana.js', dist), 'utf8')).toMatch(/@solana\/web3\.js/)
  })
})
