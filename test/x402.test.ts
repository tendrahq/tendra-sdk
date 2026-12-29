// Offline: global fetch is stubbed; nothing leaves the machine.
// Tests run against the built package (dist/, `npm run build` first): the sibling sources this package bundles
// carry a tsconfig that extends the pnpm-only @gullypay/config-typescript, which vitest cannot load standalone.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GullyPayClient, X402FacilitatorError } from '../dist/index.js'
import { TOKEN_REGISTRY, getToken, isNativeAsset, DEFAULT_CONFIRMATIONS } from '../dist/wallet.js'

const calls: { url: string; init?: RequestInit }[] = []
const stub = (answer: (url: string, init?: RequestInit) => Response) =>
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init })
    return answer(String(url), init)
  })
afterEach(() => {
  vi.unstubAllGlobals()
  calls.length = 0
})

const required = {
  x402Version: 1,
  resource: { url: 'https://api.example/p' },
  accepts: [{ scheme: 'exact', network: 'base', asset: 'USDC', amount: '1000', payTo: '0x2', maxTimeoutSeconds: 60, extra: {} }],
}

describe('TendraClient (x402)', () => {
  const client = new GullyPayClient({ facilitatorUrl: 'https://gullypay.xyz/api/', apiKey: 'rk_test' })

  it('pay posts to /x402/pay with the bearer key and returns the receipt', async () => {
    stub(() => new Response(JSON.stringify({ x402Version: 1, receiptToken: 'rcpt_1', expiresAt: 'later', resource: 'r' })))
    const r = await client.pay({ resource: 'https://api.example/premium', txHash: '0xabc', network: 'base', amount: '1000', payerAddress: '0x1' })
    expect(r.receiptToken).toBe('rcpt_1')
    expect(calls[0]!.url).toBe('https://gullypay.xyz/api/x402/pay')
    expect((calls[0]!.init!.headers as Record<string, string>).Authorization).toBe('Bearer rk_test')
    expect(JSON.parse(String(calls[0]!.init!.body)).network).toBe('base')
  })

  it('an error status is an X402FacilitatorError carrying the facilitator message', async () => {
    stub(() => new Response(JSON.stringify({ message: ['Payment verification failed'] }), { status: 400 }))
    await expect(client.verify('rcpt_x')).rejects.toSatisfy(
      (e: unknown) => e instanceof X402FacilitatorError && e.status === 400 && e.operation === 'verify' && /verification failed/.test(e.detail),
    )
  })

  it('parsePaymentRequired reads X-Payment only from a 402', () => {
    expect(client.parsePaymentRequired(new Response('', { status: 402, headers: { 'X-Payment': JSON.stringify(required) } }))).toEqual(required)
    expect(client.parsePaymentRequired(new Response('', { status: 200, headers: { 'X-Payment': JSON.stringify(required) } }))).toBeNull()
    expect(client.parsePaymentRequired(new Response('', { status: 402, headers: { 'X-Payment': 'not json' } }))).toBeNull()
  })

  it('fetchWithPayment pays on 402 and retries with X-Payment-Receipt', async () => {
    let n = 0
    stub((url, init) => {
      if (url === 'https://api.example/p') {
        return ++n === 1
          ? new Response('', { status: 402, headers: { 'X-Payment': JSON.stringify(required) } })
          : new Response(`paid:${new Headers(init?.headers).get('X-Payment-Receipt')}`)
      }
      return new Response(JSON.stringify({ x402Version: 1, receiptToken: 'rcpt_2', expiresAt: '', resource: 'p' }))
    })
    const res = await client.fetchWithPayment('https://api.example/p', (r) => {
      expect(r.accepts[0]!.network).toBe('base')
      return client.pay({ resource: r.resource.url, network: 'base', amount: '1000', txHash: '0x', payerAddress: '0x1' })
    })
    expect(await res.text()).toBe('paid:rcpt_2')
    expect(n).toBe(2)
  })
})

describe('wallet helpers', () => {
  it('the token registry knows USDC on Base (6 decimals) and BSC (18)', () => {
    expect(getToken('base', 'usdc')?.decimals).toBe(6)
    expect(getToken('bsc', 'USDC')?.decimals).toBe(18)
    expect(getToken('nowhere', 'USDC')).toBeUndefined()
  })

  it('isNativeAsset: a registered or overridden token is never native', () => {
    expect(isNativeAsset('base', 'USDC')).toBe(false)
    expect(isNativeAsset('base', 'ETH', '0x0000000000000000000000000000000000000001')).toBe(false)
    expect(isNativeAsset('ethereum', 'ETH')).toBe(true)
  })

  it('the retired Gully Chain testnet (485590) is not shipped', () => {
    expect(Object.keys(TOKEN_REGISTRY)).not.toContain('gully-chain-testnet')
    expect(Object.keys(DEFAULT_CONFIRMATIONS)).toEqual([])
  })
})
