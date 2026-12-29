// Centralized RPC endpoints + chain definitions — protocol constants (like the
// token registry in ./tokens), NOT application data. One place so the verifier,
// the embedded wallet, and outbound settlement all resolve the same primary +
// fallback RPC set per chain and stay in sync.
//
// Model: every chain has an ordered list of PUBLIC endpoints. Index 0 is the
// default primary; the rest are automatic fallbacks. Callers may pass their OWN
// RPC (from env, e.g. BASE_RPC_URL) which is prepended as the new primary while
// the public endpoints remain as fallbacks — so a rate-limited/briefly-down
// public node never strands a verification or a settlement.
//
// The URLs below were each validated live (eth_chainId / getHealth returned the
// correct chain) on 2026-07-21. Public nodes are rate-limited — set a dedicated
// RPC via env for production; it becomes the primary and these back it up.

import { defineChain, fallback, http, type Chain, type Transport } from 'viem';
import { arbitrum, base, baseSepolia, mainnet, bsc } from 'viem/chains';

/**
 * Robinhood Chain — an Arbitrum L2 (chainId 4663, native ETH). EVM-compatible,
 * so the standard ERC-20 Transfer-log verifier and secp256k1 settlement key work
 * unchanged; it only needs a viem chain definition (viem/chains has none yet).
 */
/* Annotated `Chain` on purpose: an inferred defineChain() type makes the bundled @tendra/pay/wallet .d.ts import
   viem's private 'viem/_types/types/chain' (TS2307 for consumers with skipLibCheck off). */
export const robinhood: Chain = defineChain({
  id: 4663,
  name: 'Robinhood Chain',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: {
    default: { http: ['https://rpc.mainnet.chain.robinhood.com'] },
  },
  blockExplorers: {
    default: { name: 'Blockscout', url: 'https://robinhoodchain.blockscout.com' },
  },
});

/** network key → viem chain object. Single source used by every EVM path. */
export const EVM_CHAINS: Record<string, Chain> = {
  base,
  'base-sepolia': baseSepolia,
  ethereum: mainnet,
  bsc,
  arbitrum,
  robinhood,
};

/** Native gas-token symbol per EVM chain (for balance display / gas checks). */
export const NATIVE_SYMBOL: Record<string, string> = {
  base: 'ETH',
  'base-sepolia': 'ETH',
  ethereum: 'ETH',
  bsc: 'BNB',
  arbitrum: 'ETH',
  robinhood: 'ETH',
};

/**
 * Ordered public RPC endpoints per network — index 0 is the default primary,
 * the rest are automatic fallbacks. All validated live on 2026-07-21.
 *
 * Robinhood exposes only ONE keyless public endpoint (the others are Alchemy,
 * which require an API key); supply that via ROBINHOOD_RPC_URL to make it the
 * primary. Public Solana keyless RPC is likewise scarce — most now require a key
 * — so only the two reliably-open endpoints are listed. We do NOT pad these
 * lists with dead/gated URLs (that would fail closed at the worst moment).
 */
export const DEFAULT_RPCS: Record<string, string[]> = {
  base: [
    'https://mainnet.base.org',
    'https://base-rpc.publicnode.com',
    'https://base.drpc.org',
    'https://1rpc.io/base',
    'https://base.meowrpc.com',
  ],
  'base-sepolia': [
    'https://sepolia.base.org',
    'https://base-sepolia-rpc.publicnode.com',
  ],
  ethereum: [
    'https://ethereum-rpc.publicnode.com',
    'https://eth.drpc.org',
    'https://1rpc.io/eth',
    'https://cloudflare-eth.com',
    'https://eth.meowrpc.com',
  ],
  bsc: [
    'https://bsc-dataseed.binance.org',
    'https://bsc-rpc.publicnode.com',
    'https://1rpc.io/bnb',
    'https://bsc-dataseed1.defibit.io',
    'https://bsc-dataseed2.defibit.io',
  ],
  // Arbitrum One: Offchain Labs' public endpoint first (checked live 2026-11-26), then keyless public nodes.
  arbitrum: [
    'https://arb1.arbitrum.io/rpc',
    'https://arbitrum-one-rpc.publicnode.com',
    'https://arbitrum.drpc.org',
    'https://1rpc.io/arb',
  ],
  robinhood: [
    'https://rpc.mainnet.chain.robinhood.com',
  ],
  solana: [
    'https://api.mainnet-beta.solana.com',
    'https://solana-rpc.publicnode.com',
  ],
  // Solana devnet: test coins only. Its own list, so a devnet read never falls through to a mainnet node.
  'solana-devnet': [
    'https://api.devnet.solana.com',
  ],
};

/**
 * Resolve the ordered RPC URL list for a network: the caller's own `override`
 * (typically from env) first as the primary, then the validated public
 * fallbacks. De-duplicated, preserving order. Returns `[]` for unknown networks
 * with no override — callers MUST fail closed on an empty list.
 */
export function resolveRpcUrls(network: string, override?: string): string[] {
  const defaults = DEFAULT_RPCS[network] ?? [];
  const primary = override?.trim();
  const list = primary ? [primary, ...defaults] : [...defaults];
  return Array.from(new Set(list));
}

/**
 * Build a viem transport that tries the resolved RPCs in order, automatically
 * failing over to the next on transport error. `rank: false` keeps deterministic
 * primary-first ordering (no latency reshuffling) so a configured primary is
 * always preferred. Returns null when no RPC is available for the network.
 */
export function evmFallbackTransport(network: string, override?: string): Transport | null {
  const urls = resolveRpcUrls(network, override);
  if (urls.length === 0) return null;
  return fallback(urls.map((u) => http(u)), { rank: false });
}
