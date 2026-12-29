import { createPublicClient, getAddress, type Hex } from 'viem';
import { getToken } from './tokens';
import { EVM_CHAINS, NATIVE_SYMBOL, evmFallbackTransport } from './rpc';

// NOTE: on BSC both USDC and USDT use 18 decimals (unlike the 6-decimal USDC on
// Base/Ethereum/Solana). Endpoint `price` is stored in the token's base units,
// so a BSC-USDT endpoint must be priced in 18-decimal base units. Token
// contract addresses come from the shared registry in ./tokens; chains and RPC
// fallbacks come from ./rpc (Base/Ethereum/BSC/Robinhood + base-sepolia).

/** Confirmations required per network when the caller does not say (none overridden today). */
export const DEFAULT_CONFIRMATIONS: Record<string, bigint> = {};

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

export interface StablecoinVerifyParams {
  /** Network key: base | base-sepolia | ethereum | bsc | arbitrum | robinhood. */
  network: string;
  /** JSON-RPC URL for the network. */
  rpcUrl: string;
  /** Transaction hash claimed by the payer. */
  txHash: string;
  /**
   * Asset symbol (USDC, USDT, WETH…). The chain's native gas-token symbol
   * (e.g. ETH) selects native-transfer verification instead of Transfer logs.
   */
  asset: string;
  /** Address the funds must be sent to (the settlement wallet). */
  payTo: string;
  /** Minimum amount in the token's base units that must be transferred. */
  minAmount: bigint;
  /** Override the token contract (e.g. a custom deployment). */
  tokenAddressOverride?: string;
  /** Block confirmations required before accepting (default 1). */
  requiredConfirmations?: bigint;
  /**
   * When set, the funds must come FROM this address: the ERC-20 Transfer's
   * `from` (or the native tx sender) must equal it. Callers that refund or
   * credit "the payer" must pass it, or anyone could claim someone else's
   * transfer to the shared settlement address as their own.
   */
  payer?: string;
  /**
   * When one tx carries several qualifying transfers, prefer the one of exactly this amount (a checkout session's
   * unique amount). Without it the first qualifying transfer is returned, as before.
   */
  matchAmount?: bigint;
  /** Also read the block and return its timestamp (one extra RPC call). */
  withBlockTime?: boolean;
}

/**
 * What an unverified answer says about the transaction itself, so a caller never treats "not readable yet" as "failed":
 * - `pending`: the network knows the transaction; it is not mined or not confirmed yet
 * - `absent`: the network answered and has no record of it (it may still be on its way right after a wallet sent it)
 * - `unreadable`: no endpoint gave a usable answer; nothing is known
 * - `reverted`: mined and failed, no funds moved
 * Left out when the transaction succeeded but is not the payment asked for, and on configuration errors.
 */
export type UnverifiedTxState = 'pending' | 'absent' | 'unreadable' | 'reverted';

export interface StablecoinVerifyResult {
  verified: boolean;
  reason?: string;
  /** Only when not verified: see UnverifiedTxState. */
  txState?: UnverifiedTxState;
  /** On a verified payment: the amount actually transferred, in base units. */
  amount?: bigint;
  /** On a verified payment: the sender of the matched transfer (checksummed). */
  from?: string;
  /** With withBlockTime: the block timestamp of the transfer, unix seconds. */
  blockTime?: number;
}

/**
 * True when `asset` is the chain's native gas token (e.g. ETH) and no ERC-20 is
 * registered or overridden under that symbol, so the payment is a plain value
 * transfer rather than a token Transfer log.
 */
export function isNativeAsset(network: string, asset: string, tokenAddressOverride?: string): boolean {
  if (tokenAddressOverride) return false;
  const native = NATIVE_SYMBOL[network];
  if (!native || asset.toUpperCase() !== native) return false;
  return !getToken(network, asset);
}

/**
 * Verify a payment on an EVM chain: the tx must have succeeded, have enough
 * confirmations, and either contain an ERC-20 Transfer of >= minAmount of the
 * expected token to payTo, or (for the chain's native asset, e.g. ETH) be a
 * direct value transfer with tx.to == payTo and tx.value >= minAmount. Native
 * value moved by an internal call (smart-contract wallet, multicall) is NOT
 * detected and is rejected; the payer must send a plain transfer. Fail-closed — anything not positively verified
 * (unknown network/asset, missing/failed tx, RPC error) returns verified:false.
 */
export async function verifyStablecoinPayment(
  params: StablecoinVerifyParams,
): Promise<StablecoinVerifyResult> {
  const { network, rpcUrl, txHash, asset, payTo, minAmount } = params;
  const requiredConfirmations = params.requiredConfirmations ?? DEFAULT_CONFIRMATIONS[network] ?? 1n;

  if (!payTo || /^0x0{40}$/i.test(payTo)) {
    return { verified: false, reason: 'Settlement address not configured' };
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    return { verified: false, reason: 'Malformed transaction hash' };
  }
  const chain = EVM_CHAINS[network];
  if (!chain) {
    return { verified: false, reason: `Unsupported network: ${network}` };
  }

  // Primary (caller/env) RPC first, then validated public fallbacks. Null only
  // when the network has neither an override nor any known public endpoint.
  const transport = evmFallbackTransport(network, rpcUrl);
  if (!transport) {
    return { verified: false, reason: `No RPC configured for network: ${network}` };
  }

  const native = isNativeAsset(network, asset, params.tokenAddressOverride);
  const tokenAddr = native
    ? undefined
    : (params.tokenAddressOverride ?? getToken(network, asset)?.address)?.toLowerCase();
  if (!native && !tokenAddr) {
    return { verified: false, reason: `Unsupported asset ${asset} on ${network}` };
  }

  let expectedTo: string;
  try {
    expectedTo = getAddress(payTo);
  } catch {
    return { verified: false, reason: 'Invalid settlement address' };
  }
  let expectedFrom: string | null = null;
  if (params.payer != null) {
    try {
      expectedFrom = getAddress(params.payer);
    } catch {
      return { verified: false, reason: 'Invalid payer address' };
    }
  }

  const client = createPublicClient({ chain, transport });

  try {
    let receipt;
    try {
      receipt = await client.getTransactionReceipt({ hash: txHash as Hex });
    } catch (e) {
      if ((e as Error)?.name !== 'TransactionReceiptNotFoundError') throw e;
      // No receipt: a transaction the network still holds is on its way; one it never saw is absent.
      try {
        await client.getTransaction({ hash: txHash as Hex });
      } catch (e2) {
        if ((e2 as Error)?.name !== 'TransactionNotFoundError') throw e2;
        return { verified: false, reason: 'Transaction not found on the network yet', txState: 'absent' };
      }
      return { verified: false, reason: 'Transaction sent, waiting for confirmation', txState: 'pending' };
    }
    if (receipt.status !== 'success') {
      return { verified: false, reason: 'Transaction did not succeed on-chain', txState: 'reverted' };
    }

    const currentBlock = await client.getBlockNumber();
    if (currentBlock - receipt.blockNumber < requiredConfirmations) {
      return { verified: false, reason: 'Insufficient confirmations', txState: 'pending' };
    }
    const blockTimeOf = async (): Promise<{ blockTime?: number }> => {
      if (!params.withBlockTime) return {};
      const block = await client.getBlock({ blockNumber: receipt.blockNumber });
      return { blockTime: Number(block.timestamp) };
    };

    if (native) {
      const tx = await client.getTransaction({ hash: txHash as Hex });
      let to: string | null = null;
      try {
        to = tx.to ? getAddress(tx.to) : null;
      } catch {
        to = null;
      }
      if (to !== expectedTo || BigInt(tx.value ?? 0n) < minAmount) {
        return {
          verified: false,
          reason: 'No matching native transfer to settlement address for the required amount',
        };
      }
      const sender = getAddress(tx.from);
      if (expectedFrom && sender !== expectedFrom) {
        return { verified: false, reason: 'Transfer was not sent by the payer' };
      }
      return { verified: true, amount: BigInt(tx.value ?? 0n), from: sender, ...(await blockTimeOf()) };
    }

    // Transfers of the expected token to the settlement address for >= minAmount.
    const transfers: Array<{ from: string; value: bigint }> = [];
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== tokenAddr) continue;
      if (log.topics.length < 3 || log.topics[0]?.toLowerCase() !== TRANSFER_TOPIC) continue;
      try {
        const to = getAddress(`0x${log.topics[2]!.slice(-40)}`);
        const from = getAddress(`0x${log.topics[1]!.slice(-40)}`);
        const value = BigInt(log.data === '0x' ? '0x0' : log.data);
        if (to === expectedTo && value >= minAmount) transfers.push({ from, value });
      } catch {
        // malformed log: ignore
      }
    }

    if (transfers.length === 0) {
      return {
        verified: false,
        reason: 'No matching token transfer to settlement address for the required amount',
      };
    }
    const candidates = expectedFrom ? transfers.filter((t) => t.from === expectedFrom) : transfers;
    const match = (params.matchAmount != null ? candidates.find((t) => t.value === params.matchAmount) : undefined) ?? candidates[0];
    if (!match) {
      return { verified: false, reason: 'Transfer was not sent by the payer' };
    }

    return { verified: true, amount: match.value, from: match.from, ...(await blockTimeOf()) };
  } catch {
    return { verified: false, reason: 'Could not verify transaction on-chain', txState: 'unreadable' };
  }
}
