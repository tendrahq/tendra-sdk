// Single source of truth for stablecoin token metadata across the platform.
// These are protocol constants (like chain IDs) — public token contract
// addresses / SPL mints and their on-chain decimals — NOT application data.
//
// Everything that needs a token address or its decimals (the EVM verifier, the
// Solana verifier, and the checkout crypto pricing) reads from THIS registry so
// the chain set (Base / Ethereum / BSC / Solana / Arbitrum / Robinhood — no Polygon)
// stays in sync in exactly one place. Non-registry assets are
// supplied at call sites via *Override params.
//
// IMPORTANT: `decimals` differs per chain — USDC/USDT are 6 decimals on
// Base / Ethereum / Solana but 18 decimals on BSC. Amounts must be computed
// against the per-chain value here, never a hardcoded 6.

export interface TokenInfo {
  /** ERC-20 contract (0x…) for EVM chains, or SPL mint (base58) for Solana. */
  address: string;
  /** On-chain decimals for the token on this network. */
  decimals: number;
}

// network key → asset symbol → token metadata.
export const TOKEN_REGISTRY: Record<string, Record<string, TokenInfo>> = {
  base: {
    USDC: { address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', decimals: 6 },
    USDT: { address: '0xfde4c96c8593536e31f229ea8f37b2ada2699bb2', decimals: 6 },
  },
  'base-sepolia': {
    USDC: { address: '0x036cbd53842c5426634e7929541ec2318f3dcf7e', decimals: 6 },
  },
  ethereum: {
    USDC: { address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals: 6 },
    USDT: { address: '0xdac17f958d2ee523a2206206994597c13d831ec7', decimals: 6 },
  },
  // On BSC both USDC and USDT use 18 decimals (unlike the 6-decimal USDC on
  // Base/Ethereum/Solana).
  bsc: {
    USDC: { address: '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', decimals: 18 },
    USDT: { address: '0x55d398326f99059ff775485246999027b3197955', decimals: 18 },
  },
  solana: {
    USDC: { address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
    USDT: { address: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6 },
  },
  // Arbitrum One (chainId 42161): native USDC issued by Circle. Address from Circle's USDC contract list
  // (developers.circle.com/stablecoins/usdc-contract-addresses) and read on chain 2026-11-26: name "USD Coin",
  // symbol USDC, 6 decimals. Bridged USDC.e (0xff97…5cc8) is NOT accepted.
  arbitrum: {
    USDC: { address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', decimals: 6 },
  },
  // Robinhood Chain (Arbitrum Orbit L2, chainId 4663): Global Dollar (USDG) by Paxos, the chain's native stablecoin.
  // Address from Paxos' USDG mainnet page (docs.paxos.com/guides/stablecoin/usdg/mainnet, "Robinhood Mainnet") and
  // read on chain 2026-11-26: name "Global Dollar", symbol USDG, 6 decimals. Issuer-controlled (pausable, upgradeable).
  // Robinhood has no published USDC/USDT; an `<ASSET>_TOKEN_ROBINHOOD` env override still wins (verifier convention).
  robinhood: {
    USDG: { address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', decimals: 6 },
  },
};

/** Look up a token's on-chain metadata, or undefined if unknown on that chain. */
export function getToken(network: string, asset: string): TokenInfo | undefined {
  return TOKEN_REGISTRY[network]?.[asset.toUpperCase()];
}
