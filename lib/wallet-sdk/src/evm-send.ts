import {
  createPublicClient,
  encodeFunctionData,
  erc20Abi,
  keccak256,
  parseAbi,
  type Hex,
  type Address,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { EVM_CHAINS, evmFallbackTransport } from './rpc';

/**
 * Two-phase EVM transfers for outbound payouts (a funding hot
 * wallet). Signing is separated from broadcasting so the caller can persist the
 * transaction hash BEFORE the network ever sees the transaction: whatever
 * happens during broadcast (timeout, crash, RPC error) the payout is then
 * tracked by hash and can be re-broadcast or confirmed, never duplicated.
 */

export interface SignEvmTransferParams {
  /** Network key from EVM_CHAINS (e.g. 'base'). */
  network: string;
  /** Optional primary RPC URL; public fallbacks are appended. */
  rpcUrl?: string;
  /** Hex private key of the sender. Used only in-memory to sign. */
  privateKey: Hex;
  to: Address;
  /** Amount in base units (wei for native, token base units for ERC-20). */
  amount: bigint;
  /** ERC-20 contract to transfer; omitted = native value transfer. */
  tokenAddress?: Address;
}

export interface SignedEvmTransfer {
  hash: Hex;
  rawTransaction: Hex;
  from: Address;
  nonce: number;
  chainId: number;
}

export class EvmSendError extends Error {
  constructor(
    /** 'prepare' errors happened before anything was signed or broadcast. */
    public readonly stage: 'prepare' | 'broadcast' | 'status',
    message: string,
  ) {
    super(message);
    this.name = 'EvmSendError';
  }
}

function publicClientFor(network: string, rpcUrl?: string) {
  const chain = EVM_CHAINS[network];
  if (!chain) throw new EvmSendError('prepare', `Unsupported EVM network "${network}".`);
  const transport = evmFallbackTransport(network, rpcUrl);
  if (!transport) throw new EvmSendError('prepare', `No RPC endpoint available for "${network}".`);
  return { chain, client: createPublicClient({ chain, transport }) };
}

/** Sender address for a private key (no network access). */
export function evmAddressFromPrivateKey(privateKey: Hex): Address {
  return privateKeyToAccount(privateKey).address;
}

/**
 * Build, gas-estimate and sign a transfer locally. Nothing is broadcast. The
 * returned `hash` is keccak256 of the signed transaction and is therefore the
 * on-chain hash the transaction will have once {@link broadcastSignedEvmTransaction}
 * sends it. Uses the 'pending' nonce so it queues behind the wallet's in-flight
 * transactions.
 */
export async function signEvmTransfer(params: SignEvmTransferParams): Promise<SignedEvmTransfer> {
  const { chain, client } = publicClientFor(params.network, params.rpcUrl);
  const account = privateKeyToAccount(params.privateKey);
  if (params.amount <= 0n) throw new EvmSendError('prepare', 'Amount must be positive.');
  if (!/^0x[0-9a-fA-F]{40}$/.test(params.to)) throw new EvmSendError('prepare', 'Invalid destination address.');

  const call = params.tokenAddress
    ? {
        to: params.tokenAddress,
        value: 0n,
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [params.to, params.amount] }),
      }
    : { to: params.to, value: params.amount, data: undefined as Hex | undefined };

  try {
    const request = await client.prepareTransactionRequest({
      account,
      chain,
      to: call.to,
      value: call.value,
      data: call.data,
      nonce: await client.getTransactionCount({ address: account.address, blockTag: 'pending' }),
    });
    const rawTransaction = await account.signTransaction(request as Parameters<typeof account.signTransaction>[0]);
    return {
      hash: keccak256(rawTransaction),
      rawTransaction,
      from: account.address,
      nonce: Number(request.nonce),
      chainId: chain.id,
    };
  } catch (e) {
    throw new EvmSendError('prepare', e instanceof Error ? e.message : String(e));
  }
}

/** Broadcast a signed transaction. Re-broadcasting the same raw tx is harmless. */
export async function broadcastSignedEvmTransaction(params: {
  network: string;
  rpcUrl?: string;
  rawTransaction: Hex;
}): Promise<Hex> {
  const { client } = publicClientFor(params.network, params.rpcUrl);
  try {
    return await client.sendRawTransaction({ serializedTransaction: params.rawTransaction });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // Already in the mempool or already mined: the hash is unchanged, so treat
    // these as a successful (repeat) broadcast.
    if (/already known|ALREADY_EXISTS|nonce too low|already imported/i.test(msg)) {
      return keccak256(params.rawTransaction);
    }
    throw new EvmSendError('broadcast', msg);
  }
}

export interface EvmTxStatus {
  status: 'pending' | 'success' | 'reverted';
  blockNumber?: bigint;
  confirmations?: bigint;
}

/** Receipt lookup; `pending` when the transaction is not mined (or unknown). */
export async function getEvmTransactionStatus(params: {
  network: string;
  rpcUrl?: string;
  hash: Hex;
}): Promise<EvmTxStatus> {
  const { client } = publicClientFor(params.network, params.rpcUrl);
  try {
    const receipt = await client.getTransactionReceipt({ hash: params.hash }).catch(() => null);
    if (!receipt) return { status: 'pending' };
    const head = await client.getBlockNumber();
    return {
      status: receipt.status === 'success' ? 'success' : 'reverted',
      blockNumber: receipt.blockNumber,
      confirmations: head - receipt.blockNumber + 1n,
    };
  } catch (e) {
    throw new EvmSendError('status', e instanceof Error ? e.message : String(e));
  }
}

/** Native and (optionally) ERC-20 balance of an address, in base units. */
export async function getEvmBalances(params: {
  network: string;
  rpcUrl?: string;
  address: Address;
  tokenAddress?: Address;
}): Promise<{ native: bigint; token: bigint | null }> {
  const { client } = publicClientFor(params.network, params.rpcUrl);
  const native = await client.getBalance({ address: params.address });
  const token = params.tokenAddress
    ? await client.readContract({
        address: params.tokenAddress,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [params.address],
      })
    : null;
  return { native, token };
}

const AGGREGATOR_ABI = parseAbi([
  'function decimals() view returns (uint8)',
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
]);

/**
 * Read a Chainlink-compatible aggregator (RedStone adapters
 * implement `latestRoundData`/`decimals`). Returns the raw answer, its decimals
 * and the feed's own `updatedAt` (unix seconds) for staleness checks.
 */
export async function readAggregatorPrice(params: {
  network: string;
  rpcUrl?: string;
  aggregator: Address;
}): Promise<{ answer: bigint; decimals: number; updatedAt: number }> {
  const { client } = publicClientFor(params.network, params.rpcUrl);
  const [decimals, round] = await Promise.all([
    client.readContract({ address: params.aggregator, abi: AGGREGATOR_ABI, functionName: 'decimals' }),
    client.readContract({ address: params.aggregator, abi: AGGREGATOR_ABI, functionName: 'latestRoundData' }),
  ]);
  return { answer: round[1], decimals: Number(decimals), updatedAt: Number(round[3]) };
}
