/**
 * @tendra/pay: the Tendra SDK.
 *
 *   import { TendraClient, tendra } from '@tendra/pay'                x402 facilitator client + Agent Wallets (no dependencies)
 *   import { verifyStablecoinPayment } from '@tendra/pay/wallet'      wallets, routing, EVM on-chain verification (needs viem)
 *   import { verifySolanaStablecoinPayment } from '@tendra/pay/solana' Solana verification and sends (needs @solana/web3.js + @solana/spl-token)
 *
 * Built from the workspace sources of packages/x402-sdk and packages/wallet-sdk, staged by scripts/stage-src.mjs.
 * The GullyPay* names are kept as deprecated aliases so code written against @gullylabs/pay 0.1 keeps compiling.
 */
export * from '../lib/x402-sdk/src/index.js'
