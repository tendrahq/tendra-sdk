<!-- org-header: generated; do not edit by hand -->
<a href="https://tendrahq.xyz/"><img src="https://raw.githubusercontent.com/tendrahq/.github/main/profile/assets/banner-dark.png" alt="Tendra. Take payment in stablecoins. Settled to your own wallet." width="100%"></a>

<p align="center"><b>The Tendra SDK: x402 payments for APIs and AI agents, settled in stablecoins.</b></p>
<p align="center"><a href="https://tendrahq.xyz/">Website</a> · <a href="https://docs.tendrahq.xyz/">Docs</a> · <a href="https://app.tendrahq.xyz/">App</a> · <a href="https://status.gullylabs.xyz/">Status</a> · <a href="https://t.me/tendrahq">Telegram</a> · <a href="https://github.com/tendrahq">GitHub</a></p>
<p align="center"><code>@tendra/pay</code> · <code>MIT</code></p>
<!-- /org-header -->
<!-- npm-readme: generated; do not edit by hand -->

## Install

```sh
npm i @tendra/pay
```

## Quickstart

```ts
import { TendraClient } from '@tendra/pay'

const client = new TendraClient() // https://tendrahq.xyz/api
const s = await client.status()
console.log(s.supportedNetworks, s.supportedAssets)
```

## What you can do

- The x402 facilitator client and the 402 handshake (`fetchWithPayment`)
- Verify and send stablecoin payments on EVM chains (`@tendra/pay/wallet`, with viem)
- ESM and CommonJS with types; Node 20+, Bun, Deno, edge runtimes and browsers

### Coming soon

- Agent wallets (`tendra.agent()`) and the `tendra-agent-mcp` server
- Solana payments. The helpers in `@tendra/pay/solana` work with your own node, not through Tendra

Docs: [docs.tendrahq.xyz](https://docs.tendrahq.xyz/)

Old names still work: `@gullylabs/pay`, `GullyPayClient`, `createGullyPay`, the `gullypay-agent-mcp` command.

<!-- /npm-readme -->

<details>
<summary>Full reference</summary>

| Entry | What it is | Needs |
|---|---|---|
| `@tendra/pay` | x402 facilitator client (`TendraClient`), the 402 handshake (`fetchWithPayment`), agent client (`tendra.agent()`, Soon) | nothing |
| `@tendra/pay/wallet` | wallets, payment router, token registry, EVM verification and sends, treasury vault | `viem` |
| `@tendra/pay/solana` | Solana USDC/USDT verification and SPL sends, with your own node. Tendra itself takes no Solana payments yet | `@solana/web3.js`, `@solana/spl-token`, `viem` |
| `tendra-agent-mcp` (bin) | MCP server so agents pay through a Tendra agent wallet (Soon) | nothing |

## Pay for an x402 API yourself

With a scoped `rk_...` key from the developer dashboard:

```ts
const client = new TendraClient({ apiKey: process.env.GULLYPAY_API_KEY })

const paid = await client.fetchWithPayment('https://api.example.com/premium', async (req) => {
  const { network, asset, amount, payTo } = req.accepts[0]
  const txHash = await settleOnChain({ network, asset, amount, payTo }) // your wallet code
  return client.pay({ resource: req.resource.url, network, amount, txHash, payerAddress: me })
})
await client.verify(receiptToken)
```

## Agent wallets (Soon)

Agent wallets are not switched on yet; agent payments are refused until they are.

```ts
const agent = tendra.agent(process.env.GULLYPAY_AGENT_KEY!)
const res = await agent.fetch('https://api.example.com/premium') // 402 -> pay -> retry
```

```json
{ "mcpServers": { "tendra": { "command": "npx", "args": ["-y", "-p", "@tendra/pay", "tendra-agent-mcp"], "env": { "GULLYPAY_AGENT_KEY": "agk_..." } } } }
```

## Wallet helpers

```ts
import { verifyStablecoinPayment, getToken, isNativeAsset } from '@tendra/pay/wallet'

getToken('base', 'USDC')         // { address, decimals: 6 }
isNativeAsset('ethereum', 'ETH') // true
const r = await verifyStablecoinPayment({ network: 'base', rpcUrl, txHash, payTo, asset: 'USDC', minAmount })
```

Verification fails closed: anything not positively verified is `verified: false`. EVM networks: `base`, `base-sepolia`, `ethereum`, `bsc`, `arbitrum`, `robinhood`.

## Errors

`X402FacilitatorError` (`operation`, `status`, `detail`) and `AgentPaymentError` (`status`, `code`).

The API is `https://tendrahq.xyz/api` (the default; pass `facilitatorUrl` to change it). Key prefixes (`rk_`, `agk_`), `GULLYPAY_*` variables and MCP tool names are unchanged. The facilitator id is now `tendra`; the old id `gullypay` is listed in `facilitatorAliases`. Live networks: [status](https://tendrahq.xyz/api/x402/status).

</details>
