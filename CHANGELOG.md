# Changelog

## 0.2.4 (2026-12-29)

- `repository` and `bugs` in package.json point at the public Tendra repository on GitHub
  (https://github.com/tendrahq/.github); the links in 0.2.3 went to a private repository and answered 404.
- `@tendra/pay/solana`: helpers that build one transfer paid out to several wallets in the same transaction and check it on chain
  against your own nodes (`buildSolanaSplit`, `readSolanaSplit`, `verifySolanaDirect`, `findSolanaReference` and the functions
  around them). They are building blocks: Tendra itself takes no Solana payments yet.
- `@tendra/pay/wallet`: an unverified payment can carry `txState` (`pending`, `absent`, `unreadable` or `reverted`), so a
  payment that is still on its way is not read as a failed one.
- Nothing was removed or renamed.
- `@gullylabs/pay` 0.2.4 is the alias of this version.

## 0.2.3 (2026-12-20)

- The default API is `https://tendrahq.xyz/api` (the client, the Agent Wallets client and the MCP server). No address on
  the old domain is left in the package; the old API host keeps answering for older versions.
- `new TendraClient()` with no options uses that default instead of throwing a TypeError. `DEFAULT_FACILITATOR_URL` is
  exported.
- `/x402/status` now says `"facilitator": "tendra"` and lists the old id in `facilitatorAliases: ["gullypay"]`
  (typed in `X402StatusResponse`).
- `@gullylabs/pay` 0.2.3 is the alias of this version.

## 0.2.2 (2026-12-20)

- `tendra-agent-mcp --help` and `--version` no longer start the server. `--help` lists the setup, the tools and the
  links: site, docs, status, support and the update command. `--version` prints the version and docs.tendrahq.xyz.
  On a colour terminal both open with the Tendra mark as six lines of ASCII. The mark is off under `NO_COLOR`,
  `TERM=dumb`, CI and on a pipe.
- Started as `gullypay-agent-mcp`, the server says on stderr that the bin is now `tendra-agent-mcp` in `@tendra/pay`.
  stdout stays the protocol only.
- `@gullylabs/pay` 0.2.2 is the alias of this version. (0.2.1 was the domain-sweep and repository release, #181.)

## 0.2.0 - unreleased

- Renamed to `@tendra/pay` (Tendra, formerly Gully Pay). `@gullylabs/pay` 0.2.0 is a thin alias that re-exports this
  package (root, `./wallet`, `./solana`) and keeps the `gullypay-agent-mcp` bin.
- New names `TendraClient`, `TendraAgent`, `tendra`, `createTendra` are the primary names; `GullyPayClient`,
  `GullyPayAgent`, `gullyPay` and `createGullyPay` stay as `@deprecated` aliases (same objects).
- The MCP server reads `TENDRA_AGENT_KEY`, `TENDRA_API_URL` and `TENDRA_MAX_AMOUNT` (the `GULLYPAY_*` names still work).
- Breaking (0.x minor): `swapErc20` (`@tendra/pay/wallet`, the 0x Swap API) is removed. Every Gully Labs swap runs
  through RouterHouse (https://docs.routerhouse.xyz, `GET /v1/order`).
- New bin `tendra-agent-mcp` (same server as `gullypay-agent-mcp`) and a `@tendra/pay/mcp-server` subpath.
- Fix: the MCP server bin now starts when npm links it as a symlink (macOS/Linux); 0.1.x only started when the
  script path ended in `mcp-server.js`.
- Fix: the Agent Wallets client and MCP server default to the API path on the old domain; its `api.` host has no DNS
  record.
- Breaking (0.x minor): the retired testnet (chain 485590) is gone: `gullyChainTestnet`, the
  `gully-chain-testnet` network in `EVM_CHAINS`, `DEFAULT_RPCS`, `NATIVE_SYMBOL`, `TOKEN_REGISTRY`,
  `DEFAULT_CONFIRMATIONS` and `AGENT_WALLET_DEPLOYMENTS` (now empty), `GULLY_CHAIN_NETWORK`,
  `isGullyChainSettlement` and the `preferSettlement: 'gully-chain'` option.


## 0.1.1

- Types only, no runtime change: 0.1.0's `dist/wallet.d.ts` imported viem's private `viem/_types/types/chain`
  (inferred `defineChain()` types of `robinhood` and `gullyChainTestnet`), TS2307 for a consumer with
  `skipLibCheck` off. Both are now typed `Chain`. `npm run check:dts` type-checks every entry point as a
  consumer (ESM + CommonJS, skipLibCheck off) and runs in the release workflow after the build.

## 0.1.0 - 2026-11-11

- First public release of `@gullylabs/pay`, the merge of the unpublished `@gullypay/x402-sdk` 0.0.1 and `@gullypay/wallet-sdk` 0.0.1: `GullyPayClient` (x402 status, pay, verify, refund, `fetchWithPayment`), `GullyPayAgent` / `gullyPay.agent()` Agent Wallets, the `gullypay-agent-mcp` MCP server, and `@gullylabs/pay/wallet` (account-abstraction wallet, payment router, token registry, EVM verification and sends, treasury vault, agent wallet contract helpers) and `@gullylabs/pay/solana` (Solana verification and SPL sends).
- ESM and CommonJS builds with TypeScript types. The root entry has no dependencies; `/wallet` needs `viem`; `/solana` needs `viem` and the Solana packages.
- Default RPCs for the testnet chain 485590 (since retired and removed in 0.2.0). Node 20 or newer.
