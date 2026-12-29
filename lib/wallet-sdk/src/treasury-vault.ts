import {
  createPublicClient,
  createWalletClient,
  erc20Abi,
  parseAbi,
  parseEventLogs,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { EVM_CHAINS, evmFallbackTransport } from './rpc';

/**
 * Tendra Treasury: reads and writes against a GullyTreasuryVault
 * (ERC-4626 + queued withdrawals).
 * Every write waits for the receipt and returns the decoded vault events, so
 * the API records exactly what the chain did (shares minted/burned, request id).
 */

export const TREASURY_VAULT_ABI = parseAbi([
  'function asset() view returns (address)',
  'function decimals() view returns (uint8)',
  'function totalAssets() view returns (uint256)',
  'function totalSupply() view returns (uint256)',
  'function idleAssets() view returns (uint256)',
  'function strategyAssets() view returns (uint256)',
  'function sharePrice() view returns (uint256)',
  'function isSimulation() view returns (bool)',
  'function bufferBps() view returns (uint16)',
  'function maxQueueWait() view returns (uint64)',
  'function feeBps() view returns (uint16)',
  'function pendingShares() view returns (uint256)',
  'function depositsPaused() view returns (bool)',
  'function strategy() view returns (address)',
  'function balanceOf(address) view returns (uint256)',
  'function maxWithdraw(address) view returns (uint256)',
  'function maxRedeem(address) view returns (uint256)',
  'function previewRedeem(uint256) view returns (uint256)',
  'function previewWithdraw(uint256) view returns (uint256)',
  'function convertToAssets(uint256) view returns (uint256)',
  'function requests(uint256) view returns (address owner, address receiver, uint128 shares, uint64 requestedAt, uint8 status)',
  'function deposit(uint256 assets, address receiver) returns (uint256)',
  'function withdraw(uint256 assets, address receiver, address owner) returns (uint256)',
  'function redeem(uint256 shares, address receiver, address owner) returns (uint256)',
  'function requestRedeem(uint256 shares, address receiver, address owner) returns (uint256)',
  'function fulfillRedeem(uint256 id) returns (uint256)',
  'function cancelRedeem(uint256 id)',
  'function rebalance()',
  'event Deposit(address indexed sender, address indexed owner, uint256 assets, uint256 shares)',
  'event Withdraw(address indexed sender, address indexed receiver, address indexed owner, uint256 assets, uint256 shares)',
  'event WithdrawalRequested(uint256 indexed id, address indexed owner, address indexed receiver, uint256 shares, uint64 dueBy)',
  'event WithdrawalFulfilled(uint256 indexed id, address indexed caller, uint256 assets, uint256 shares)',
  'event WithdrawalCancelled(uint256 indexed id, address indexed owner, uint256 shares)',
]);

const STRATEGY_ABI = parseAbi(['function description() view returns (string)']);

export class TreasuryVaultError extends Error {
  constructor(
    /** 'prepare' = nothing was broadcast; 'reverted' = mined and reverted; 'unknown' = broadcast, outcome not known. */
    public readonly stage: 'prepare' | 'reverted' | 'unknown',
    message: string,
    public readonly hash?: Hex,
  ) {
    super(message);
    this.name = 'TreasuryVaultError';
  }
}

function clients(network: string, rpcUrl?: string) {
  const chain = EVM_CHAINS[network];
  if (!chain) throw new TreasuryVaultError('prepare', `Unsupported EVM network "${network}".`);
  const transport = evmFallbackTransport(network, rpcUrl);
  if (!transport) throw new TreasuryVaultError('prepare', `No RPC endpoint available for "${network}".`);
  return { chain, transport, client: createPublicClient({ chain, transport }) };
}

export interface TreasuryVaultState {
  chainId: number;
  blockNumber: bigint;
  blockTimestamp: number;
  asset: Address;
  decimals: number;
  totalAssets: bigint;
  totalSupply: bigint;
  idleAssets: bigint;
  strategyAssets: bigint;
  /** Assets per share, scaled 1e18 (net of owed fees). */
  sharePrice: bigint;
  isSimulation: boolean;
  bufferBps: number;
  maxQueueWaitSec: number;
  feeBps: number;
  pendingShares: bigint;
  depositsPaused: boolean;
  strategy: Address;
  strategyDescription: string | null;
  /** Present when `account` was given. */
  account?: {
    shares: bigint;
    maxWithdraw: bigint;
    maxRedeem: bigint;
    assetBalance: bigint;
    allowance: bigint;
  };
}

/** One consistent read of the vault (all calls pinned to the same block). */
export async function readTreasuryVault(params: {
  network: string;
  rpcUrl?: string;
  vault: Address;
  account?: Address;
}): Promise<TreasuryVaultState> {
  const { client } = clients(params.network, params.rpcUrl);
  const block = await client.getBlock({ blockTag: 'latest' });
  const blockNumber = block.number!;
  const v = { address: params.vault, abi: TREASURY_VAULT_ABI, blockNumber } as const;
  const [chainId, asset, decimals, totalAssets, totalSupply, idleAssets, strategyAssets, sharePrice, isSimulation, bufferBps, maxQueueWait, feeBps, pendingShares, depositsPaused, strategy] =
    await Promise.all([
      client.getChainId(),
      client.readContract({ ...v, functionName: 'asset' }),
      client.readContract({ ...v, functionName: 'decimals' }),
      client.readContract({ ...v, functionName: 'totalAssets' }),
      client.readContract({ ...v, functionName: 'totalSupply' }),
      client.readContract({ ...v, functionName: 'idleAssets' }),
      client.readContract({ ...v, functionName: 'strategyAssets' }),
      client.readContract({ ...v, functionName: 'sharePrice' }),
      client.readContract({ ...v, functionName: 'isSimulation' }),
      client.readContract({ ...v, functionName: 'bufferBps' }),
      client.readContract({ ...v, functionName: 'maxQueueWait' }),
      client.readContract({ ...v, functionName: 'feeBps' }),
      client.readContract({ ...v, functionName: 'pendingShares' }),
      client.readContract({ ...v, functionName: 'depositsPaused' }),
      client.readContract({ ...v, functionName: 'strategy' }),
    ]);
  let strategyDescription: string | null = null;
  if (strategy && !/^0x0{40}$/i.test(strategy)) {
    strategyDescription = await client
      .readContract({ address: strategy, abi: STRATEGY_ABI, functionName: 'description', blockNumber })
      .catch(() => null);
  }
  const state: TreasuryVaultState = {
    chainId,
    blockNumber,
    blockTimestamp: Number(block.timestamp),
    asset,
    decimals,
    totalAssets,
    totalSupply,
    idleAssets,
    strategyAssets,
    sharePrice,
    isSimulation,
    bufferBps,
    maxQueueWaitSec: Number(maxQueueWait),
    feeBps,
    pendingShares,
    depositsPaused,
    strategy,
    strategyDescription,
  };
  if (params.account) {
    const a = params.account;
    const [shares, maxWithdraw, maxRedeem, assetBalance, allowance] = await Promise.all([
      client.readContract({ ...v, functionName: 'balanceOf', args: [a] }),
      client.readContract({ ...v, functionName: 'maxWithdraw', args: [a] }),
      client.readContract({ ...v, functionName: 'maxRedeem', args: [a] }),
      client.readContract({ address: asset, abi: erc20Abi, functionName: 'balanceOf', args: [a], blockNumber }),
      client.readContract({ address: asset, abi: erc20Abi, functionName: 'allowance', args: [a, params.vault], blockNumber }),
    ]);
    state.account = { shares, maxWithdraw, maxRedeem, assetBalance, allowance };
  }
  return state;
}

/** previewRedeem / previewWithdraw / requests(id) at the latest block. */
export async function previewTreasuryVault(params: {
  network: string;
  rpcUrl?: string;
  vault: Address;
  fn: 'previewRedeem' | 'previewWithdraw' | 'convertToAssets';
  value: bigint;
}): Promise<bigint> {
  const { client } = clients(params.network, params.rpcUrl);
  return client.readContract({ address: params.vault, abi: TREASURY_VAULT_ABI, functionName: params.fn, args: [params.value] });
}

export async function readTreasuryRequest(params: { network: string; rpcUrl?: string; vault: Address; id: bigint }) {
  const { client } = clients(params.network, params.rpcUrl);
  const [owner, receiver, shares, requestedAt, status] = await client.readContract({
    address: params.vault,
    abi: TREASURY_VAULT_ABI,
    functionName: 'requests',
    args: [params.id],
  });
  const names = ['none', 'pending', 'fulfilled', 'cancelled'] as const;
  return { owner, receiver, shares: BigInt(shares), requestedAt: Number(requestedAt), status: names[status] ?? 'none' };
}

export type TreasuryWrite =
  | { fn: 'approve'; amount: bigint }
  | { fn: 'deposit'; assets: bigint }
  | { fn: 'withdraw'; assets: bigint }
  | { fn: 'redeem'; shares: bigint }
  | { fn: 'requestRedeem'; shares: bigint }
  | { fn: 'fulfillRedeem'; id: bigint }
  | { fn: 'cancelRedeem'; id: bigint }
  | { fn: 'rebalance' };

export interface TreasuryWriteResult {
  hash: Hex;
  blockNumber: bigint;
  events: Array<{ name: string; args: Record<string, unknown> }>;
}

/**
 * Send one vault transaction from the operator account and wait for it.
 * The operator is both the receiver and the owner of every position (the
 * per-merchant split lives in the Tendra ledger).
 */
export async function writeTreasuryVault(params: {
  network: string;
  rpcUrl?: string;
  privateKey: Hex;
  vault: Address;
  /** Only needed for 'approve'. */
  asset?: Address;
  call: TreasuryWrite;
  confirmTimeoutMs?: number;
}): Promise<TreasuryWriteResult> {
  const { chain, transport, client } = clients(params.network, params.rpcUrl);
  const account = privateKeyToAccount(params.privateKey);
  const wallet = createWalletClient({ account, chain, transport });
  const me = account.address;
  const c = params.call;
  let hash: Hex;
  try {
    if (c.fn === 'approve') {
      if (!params.asset) throw new Error('asset address required for approve');
      hash = await wallet.writeContract({ address: params.asset, abi: erc20Abi, functionName: 'approve', args: [params.vault, c.amount] });
    } else {
      const base = { address: params.vault, abi: TREASURY_VAULT_ABI, account } as const;
      const req =
        c.fn === 'deposit' ? { ...base, functionName: 'deposit' as const, args: [c.assets, me] as const }
        : c.fn === 'withdraw' ? { ...base, functionName: 'withdraw' as const, args: [c.assets, me, me] as const }
        : c.fn === 'redeem' ? { ...base, functionName: 'redeem' as const, args: [c.shares, me, me] as const }
        : c.fn === 'requestRedeem' ? { ...base, functionName: 'requestRedeem' as const, args: [c.shares, me, me] as const }
        : c.fn === 'fulfillRedeem' ? { ...base, functionName: 'fulfillRedeem' as const, args: [c.id] as const }
        : c.fn === 'cancelRedeem' ? { ...base, functionName: 'cancelRedeem' as const, args: [c.id] as const }
        : { ...base, functionName: 'rebalance' as const, args: [] as const };
      // Simulate first: a revert is reported before anything is broadcast.
      const sim = await client.simulateContract(req as never);
      hash = await wallet.writeContract((sim as unknown as { request: never }).request);
    }
  } catch (e) {
    throw new TreasuryVaultError('prepare', e instanceof Error ? e.message.split('\n')[0]! : String(e));
  }
  let receipt;
  try {
    receipt = await client.waitForTransactionReceipt({ hash, timeout: params.confirmTimeoutMs ?? 90_000 });
  } catch (e) {
    throw new TreasuryVaultError('unknown', `Transaction ${hash} sent but not confirmed: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`, hash);
  }
  if (receipt.status !== 'success') throw new TreasuryVaultError('reverted', `Transaction ${hash} reverted`, hash);
  const logs = parseEventLogs({ abi: TREASURY_VAULT_ABI, logs: receipt.logs.filter((l) => l.address.toLowerCase() === params.vault.toLowerCase()) });
  return {
    hash,
    blockNumber: receipt.blockNumber,
    events: logs.map((l) => ({ name: l.eventName, args: l.args as Record<string, unknown> })),
  };
}

/** Outcome of a vault transaction sent earlier (resolves movements whose outcome was unknown). */
export async function readTreasuryReceipt(params: { network: string; rpcUrl?: string; vault: Address; hash: Hex }): Promise<
  { status: 'missing' } | { status: 'reverted' } | { status: 'success'; events: Array<{ name: string; args: Record<string, unknown> }> }
> {
  const { client } = clients(params.network, params.rpcUrl);
  const receipt = await client.getTransactionReceipt({ hash: params.hash }).catch(() => null);
  if (!receipt) return { status: 'missing' };
  if (receipt.status !== 'success') return { status: 'reverted' };
  const logs = parseEventLogs({ abi: TREASURY_VAULT_ABI, logs: receipt.logs.filter((l) => l.address.toLowerCase() === params.vault.toLowerCase()) });
  return { status: 'success', events: logs.map((l) => ({ name: l.eventName, args: l.args as Record<string, unknown> })) };
}

/** The WithdrawalFulfilled event for a queued request (fulfilment is permissionless, so a third party may have done it). */
export async function findTreasuryFulfilment(params: { network: string; rpcUrl?: string; vault: Address; id: bigint; fromBlock?: bigint }): Promise<{ hash: Hex; assets: bigint; shares: bigint } | null> {
  const { client } = clients(params.network, params.rpcUrl);
  const logs = await client.getContractEvents({
    address: params.vault,
    abi: TREASURY_VAULT_ABI,
    eventName: 'WithdrawalFulfilled',
    args: { id: params.id },
    fromBlock: params.fromBlock ?? 0n,
    toBlock: 'latest',
  });
  const l = logs[0];
  if (!l) return null;
  const a = l.args as { assets?: bigint; shares?: bigint };
  return { hash: l.transactionHash as Hex, assets: a.assets ?? 0n, shares: a.shares ?? 0n };
}
