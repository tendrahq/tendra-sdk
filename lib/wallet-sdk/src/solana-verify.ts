import { Connection, PublicKey, type Finality } from '@solana/web3.js';
import { getToken } from './tokens';
import { resolveRpcUrls } from './rpc';
import type { UnverifiedTxState } from './x402-verify';

// SPL-token mints come from the shared registry in ./tokens. Other mints are
// supplied via tokenMintOverride.

// Base58 alphabet (Bitcoin/Solana). A Solana tx signature is a 64-byte value,
// which base58-encodes to ~86-88 characters.
const BASE58_SIG = /^[1-9A-HJ-NP-Za-km-z]{64,120}$/;

export interface SolanaStablecoinVerifyParams {
  /** JSON-RPC URL for the Solana cluster. */
  rpcUrl: string;
  /** Transaction signature claimed by the payer (base58). */
  txSignature: string;
  /** Asset symbol (USDC, USDT…). */
  asset: string;
  /** Address the funds must be sent to (the settlement wallet, base58 pubkey). */
  payTo: string;
  /** Minimum amount in the token's base units that must be transferred. */
  minAmount: bigint;
  /** Override the token mint (e.g. a custom deployment). */
  tokenMintOverride?: string;
  /** Commitment the transaction must satisfy (default 'finalized'). */
  requiredCommitment?: Finality;
  /**
   * When set, the payer's token account (owner == payer, same mint) must have
   * been debited by at least the credited amount, so a third party cannot claim
   * someone else's transfer to the shared settlement address.
   */
  payer?: string;
}

export interface SolanaStablecoinVerifyResult {
  verified: boolean;
  reason?: string;
  /** Only when not verified: what is known about the transaction itself. */
  txState?: UnverifiedTxState;
  /** On a verified payment: the amount credited to the settlement address, in base units. */
  amount?: bigint;
  /** On a verified payment: the owner whose token account of that mint paid at least the credited amount, when exactly one did. */
  from?: string;
  /** On a verified payment: the block time of the transaction, unix seconds (null from the RPC = absent). */
  blockTime?: number;
}

interface ParsedTokenBalance {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount: { amount: string };
}

/**
 * Verify a stablecoin payment on Solana: the transaction must have succeeded
 * (no meta.err), be visible at the required commitment, and credit the
 * settlement address's associated token account with >= minAmount base units of
 * the expected SPL mint. Verification is done by diffing pre/postTokenBalances
 * for the owner == payTo, mint == expected account — the robust way to confirm
 * the destination was actually credited (not merely that a transfer instruction
 * was present). Fail-closed — anything not positively verified (bad signature,
 * unknown asset, RPC error, missing/failed tx, insufficient amount) returns
 * verified:false.
 */
export async function verifySolanaStablecoinPayment(
  params: SolanaStablecoinVerifyParams,
): Promise<SolanaStablecoinVerifyResult> {
  const { rpcUrl, txSignature, asset, payTo, minAmount } = params;
  const commitment: Finality = params.requiredCommitment ?? 'finalized';

  // Guard: settlement address not configured. The EVM zero address is the
  // platform default when no wallet is set; it is not a valid Solana pubkey.
  if (!payTo || /^0x0{40}$/i.test(payTo) || /^1{32,44}$/.test(payTo)) {
    return { verified: false, reason: 'Settlement address not configured' };
  }
  if (!txSignature || !BASE58_SIG.test(txSignature)) {
    return { verified: false, reason: 'Malformed transaction signature' };
  }
  const rpcUrls = resolveRpcUrls('solana', rpcUrl);
  if (rpcUrls.length === 0) {
    return { verified: false, reason: 'No RPC configured for network: solana' };
  }

  const expectedMint = params.tokenMintOverride ?? getToken('solana', asset)?.address;
  if (!expectedMint) {
    return { verified: false, reason: `Unsupported asset ${asset} on solana` };
  }

  let expectedOwner: string;
  let expectedMintKey: string;
  try {
    expectedOwner = new PublicKey(payTo).toBase58();
    expectedMintKey = new PublicKey(expectedMint).toBase58();
  } catch {
    return { verified: false, reason: 'Invalid settlement address' };
  }
  let expectedPayer: string | null = null;
  if (params.payer != null) {
    try {
      expectedPayer = new PublicKey(params.payer).toBase58();
    } catch {
      return { verified: false, reason: 'Invalid payer address' };
    }
  }

  // Try each RPC in order (caller/env primary → validated public fallbacks). A
  // transient RPC error or a not-yet-propagated tx falls through to the next
  // endpoint; a DEFINITIVE negative (tx failed on-chain, or the destination was
  // not credited) returns immediately — another RPC cannot change that verdict.
  let lastReason = 'Could not verify transaction on-chain';
  let lastState: UnverifiedTxState = 'unreadable';
  for (const url of rpcUrls) {
    try {
      const connection = new Connection(url, commitment);
      const tx = await connection.getParsedTransaction(txSignature, {
        commitment,
        maxSupportedTransactionVersion: 0,
      });

      if (!tx || !tx.meta) {
        lastReason = 'Transaction not found at required commitment';
        lastState = 'absent';
        continue; // this RPC may lag — try the next
      }
      if (tx.meta.err) {
        return { verified: false, reason: 'Transaction did not succeed on-chain', txState: 'reverted' };
      }

      const pre = (tx.meta.preTokenBalances ?? []) as ParsedTokenBalance[];
      const post = (tx.meta.postTokenBalances ?? []) as ParsedTokenBalance[];

      // For each post-balance owned by payTo holding the expected mint, compute the
      // credited delta against the matching pre-balance (absent pre => new ATA,
      // treat as 0). Any single credited account meeting minAmount verifies.
      // Signed balance change of one token account of the expected mint.
      const deltaOf = (p: ParsedTokenBalance): bigint | null => {
        const before = pre.find((b) => b.accountIndex === p.accountIndex && b.mint === expectedMintKey);
        try {
          return BigInt(p.uiTokenAmount.amount) - (before ? BigInt(before.uiTokenAmount.amount) : 0n);
        } catch {
          return null;
        }
      };
      let creditedAmount = 0n;
      const credited = post.some((p) => {
        if (p.owner !== expectedOwner || p.mint !== expectedMintKey) return false;
        const before = pre.find(
          (b) => b.accountIndex === p.accountIndex && b.mint === expectedMintKey,
        );
        let delta: bigint;
        try {
          const postAmt = BigInt(p.uiTokenAmount.amount);
          const preAmt = before ? BigInt(before.uiTokenAmount.amount) : 0n;
          delta = postAmt - preAmt;
        } catch {
          return false;
        }
        if (delta < minAmount) return false;
        creditedAmount = delta;
        return true;
      });

      if (!credited) {
        return {
          verified: false,
          reason: 'No matching token credit to settlement address for the required amount',
        };
      }

      if (expectedPayer) {
        const debited = post.some((p) => {
          if (p.owner !== expectedPayer || p.mint !== expectedMintKey) return false;
          const d = deltaOf(p);
          return d !== null && -d >= creditedAmount;
        });
        if (!debited) {
          return { verified: false, reason: 'Transfer was not sent by the payer' };
        }
      }

      // Who paid: the one owner (not the settlement address) debited by at least the credited amount.
      const payers = [...new Set(post
        .filter((p) => p.owner && p.owner !== expectedOwner && p.mint === expectedMintKey && (() => { const d = deltaOf(p); return d !== null && -d >= creditedAmount; })())
        .map((p) => p.owner!))];
      const from = expectedPayer ?? (payers.length === 1 ? payers[0] : undefined);
      const blockTime = typeof tx.blockTime === 'number' ? tx.blockTime : undefined;
      return { verified: true, amount: creditedAmount, ...(from ? { from } : {}), ...(blockTime !== undefined ? { blockTime } : {}) };
    } catch {
      lastReason = 'Could not verify transaction on-chain';
      lastState = 'unreadable';
      // transient — try the next RPC
    }
  }

  return { verified: false, reason: lastReason, txState: lastState };
}
