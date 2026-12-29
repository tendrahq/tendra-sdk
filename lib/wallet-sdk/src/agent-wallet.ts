// Tendra Agent Wallets: chain side (contracts/agent-wallets). One GullyAgentWallet clone per AI agent, deployed by
// GullyAgentWalletFactory at an address that commits to its whole config. The API calls these helpers through
// importWalletSdk(); nothing here logs or returns a private key.

import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  encodeFunctionData,
  getAddress,
  isAddress,
  keccak256,
  parseAbi,
  recoverTypedDataAddress,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { EVM_CHAINS, evmFallbackTransport } from './rpc';

/** Agent wallet factory deployments per network. Empty until a deployment is live; pass your own factory meanwhile. */
export const AGENT_WALLET_DEPLOYMENTS: Record<string, { chainId: number; factory: Address; implementation: Address }> = {};

const CONFIG_TUPLE =
  '(address owner,address signer,address cosigner,address guardian,uint64 expiry,uint8 decimals,(uint128 perPayment,uint128 perDay,uint128 budget) limits,address[] tokens,address[] recipients)';
const PAYMENT_TUPLE = '(address token,address to,uint256 amount,bytes32 ref,uint256 nonce,uint256 deadline)';

export const agentWalletFactoryAbi = parseAbi([
  `function createWallet(${CONFIG_TUPLE} cfg, bytes32 salt) returns (address)`,
  `function predictWallet(${CONFIG_TUPLE} cfg, bytes32 salt) view returns (address)`,
  'function paymentsPaused() view returns (bool)',
  'event WalletCreated(address indexed wallet, address indexed owner, address indexed signer, address cosigner, address guardian, bytes32 salt)',
]);

export const agentWalletAbi = parseAbi([
  `function pay(${PAYMENT_TUPLE} p, bytes signerSig, bytes cosignerSig)`,
  'function executeAsOwner(bytes data, uint256 deadline, bytes signature) returns (bytes)',
  'function pause()',
  'function unpause()',
  'function revoke()',
  'function sweep(address token)',
  'function withdraw(address token, address to, uint256 amount)',
  'function setLimits((uint128 perPayment,uint128 perDay,uint128 budget) l)',
  'function setRecipient(address recipient, bool allowed)',
  'function setToken(address token, bool allowed)',
  'function setSigner(address newSigner)',
  'function setExpiry(uint64 newExpiry)',
  'function setCosigner(address newCosigner)',
  'function owner() view returns (address)',
  'function signer() view returns (address)',
  'function cosigner() view returns (address)',
  'function guardian() view returns (address)',
  'function expiry() view returns (uint64)',
  'function paused() view returns (bool)',
  'function pausedByOwner() view returns (bool)',
  'function revoked() view returns (bool)',
  'function active() view returns (bool)',
  'function spent() view returns (uint256)',
  'function today() view returns (uint256)',
  'function spentOnDay(uint256 day) view returns (uint256)',
  'function limits() view returns (uint128 perPayment, uint128 perDay, uint128 budget)',
  'function ownerNonce() view returns (uint256)',
  'function isNonceUsed(uint256 nonce) view returns (bool)',
  'function allowedRecipient(address) view returns (bool)',
  'function allowedToken(address) view returns (bool)',
  'event Paid(uint256 indexed nonce, address indexed token, address indexed to, uint256 amount, bytes32 ref, address relayer)',
  'error AlreadyInitialized()',
  'error NotOwner()',
  'error NotOwnerOrGuardian()',
  'error NotPendingOwner()',
  'error InvalidConfig(string reason)',
  'error WalletPaused()',
  'error WalletRevoked()',
  'error WalletExpired()',
  'error PaymentsStopped()',
  'error DeadlinePassed()',
  'error NonceUsed(uint256 nonce)',
  'error TokenNotAllowed(address token)',
  'error RecipientNotAllowed(address to)',
  'error ZeroAmount()',
  'error OverPerPayment(uint256 amount, uint256 cap)',
  'error OverDaily(uint256 wouldBe, uint256 cap)',
  'error OverBudget(uint256 wouldBe, uint256 cap)',
  'error BadSignerSignature()',
  'error BadCosignerSignature()',
  'error BadOwnerSignature()',
  'error FeeOnTransferToken(address token)',
  'error NotSweepable()',
  'error NativeTransferFailed()',
]);

const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)']);

export interface AgentWalletLimits {
  perPayment: bigint;
  perDay: bigint;
  budget: bigint;
}

export interface AgentWalletConfig {
  owner: Address;
  signer: Address;
  cosigner: Address;
  guardian: Address;
  expiry: bigint;
  decimals: number;
  limits: AgentWalletLimits;
  tokens: Address[];
  recipients: Address[];
}

export interface AgentPayment {
  token: Address;
  to: Address;
  amount: bigint;
  ref: Hex;
  nonce: bigint;
  deadline: bigint;
}

export class AgentWalletChainError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = 'AgentWalletChainError';
  }
}

function deployment(network: string, factoryOverride?: string) {
  const d = AGENT_WALLET_DEPLOYMENTS[network];
  const chain = EVM_CHAINS[network];
  if (!chain) throw new AgentWalletChainError(`Agent wallets are not available on ${network}`, 'unsupported_network');
  const factory = factoryOverride && isAddress(factoryOverride) ? getAddress(factoryOverride) : d?.factory;
  if (!factory) throw new AgentWalletChainError(`No agent wallet factory on ${network}`, 'unsupported_network');
  return { chain, factory, chainId: chain.id };
}

function clients(network: string, rpcUrl?: string, key?: Hex) {
  const transport = evmFallbackTransport(network, rpcUrl);
  if (!transport) throw new AgentWalletChainError(`No RPC for ${network}`, 'no_rpc');
  const chain = EVM_CHAINS[network]!;
  const pub = createPublicClient({ chain, transport });
  const wallet = key ? createWalletClient({ chain, transport, account: privateKeyToAccount(key) }) : null;
  return { pub, wallet };
}

const cfgArg = (c: AgentWalletConfig) => ({
  owner: getAddress(c.owner),
  signer: getAddress(c.signer),
  cosigner: getAddress(c.cosigner),
  guardian: getAddress(c.guardian),
  expiry: c.expiry,
  decimals: c.decimals,
  limits: { perPayment: c.limits.perPayment, perDay: c.limits.perDay, budget: c.limits.budget },
  tokens: c.tokens.map((t) => getAddress(t)),
  recipients: c.recipients.map((r) => getAddress(r)),
});

/** The address the factory will (or did) deploy this exact config to. */
export async function predictAgentWallet(p: { network: string; rpcUrl?: string; factory?: string; config: AgentWalletConfig; salt: Hex }): Promise<Address> {
  const { factory } = deployment(p.network, p.factory);
  const { pub } = clients(p.network, p.rpcUrl);
  return pub.readContract({ address: factory, abi: agentWalletFactoryAbi, functionName: 'predictWallet', args: [cfgArg(p.config), p.salt] });
}

/** Deploys the wallet (idempotent: an already deployed address is returned as is). Gas paid by `relayerKey`. */
export async function deployAgentWallet(p: { network: string; rpcUrl?: string; factory?: string; config: AgentWalletConfig; salt: Hex; relayerKey: Hex }): Promise<{ address: Address; txHash: Hex | null }> {
  const { factory } = deployment(p.network, p.factory);
  const { pub, wallet } = clients(p.network, p.rpcUrl, p.relayerKey);
  const address = await pub.readContract({ address: factory, abi: agentWalletFactoryAbi, functionName: 'predictWallet', args: [cfgArg(p.config), p.salt] });
  const code = await pub.getCode({ address });
  if (code && code !== '0x') return { address, txHash: null };
  const txHash = await wallet!.writeContract({ address: factory, abi: agentWalletFactoryAbi, functionName: 'createWallet', args: [cfgArg(p.config), p.salt], chain: wallet!.chain, account: wallet!.account! });
  const rc = await pub.waitForTransactionReceipt({ hash: txHash, timeout: 60_000 });
  if (rc.status !== 'success') throw new AgentWalletChainError('Wallet deployment reverted', 'reverted');
  return { address, txHash };
}

/** EIP-712 typed data of a payment, exactly as GullyAgentWallet hashes it. */
export function agentPaymentTypedData(p: { chainId: number; wallet: Address; payment: AgentPayment }) {
  return {
    domain: { name: 'GullyAgentWallet', version: '1', chainId: p.chainId, verifyingContract: getAddress(p.wallet) },
    types: {
      Payment: [
        { name: 'token', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'amount', type: 'uint256' },
        { name: 'ref', type: 'bytes32' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
      ],
    },
    primaryType: 'Payment' as const,
    message: {
      token: getAddress(p.payment.token),
      to: getAddress(p.payment.to),
      amount: p.payment.amount,
      ref: p.payment.ref,
      nonce: p.payment.nonce,
      deadline: p.payment.deadline,
    },
  };
}

/** EIP-712 typed data of an owner action (`executeAsOwner`). */
export function agentOwnerActionTypedData(p: { chainId: number; wallet: Address; callHash: Hex; nonce: bigint; deadline: bigint }) {
  return {
    domain: { name: 'GullyAgentWallet', version: '1', chainId: p.chainId, verifyingContract: getAddress(p.wallet) },
    types: {
      OwnerAction: [
        { name: 'callHash', type: 'bytes32' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
      ],
    },
    primaryType: 'OwnerAction' as const,
    message: { callHash: p.callHash, nonce: p.nonce, deadline: p.deadline },
  };
}

export async function signAgentPayment(key: Hex, typed: ReturnType<typeof agentPaymentTypedData>): Promise<Hex> {
  return privateKeyToAccount(key).signTypedData(typed);
}

export async function signAgentOwnerAction(key: Hex, typed: ReturnType<typeof agentOwnerActionTypedData>): Promise<Hex> {
  return privateKeyToAccount(key).signTypedData(typed);
}

/** The address that signed a payment (EOA session keys). */
export async function recoverAgentPaymentSigner(typed: ReturnType<typeof agentPaymentTypedData>, signature: Hex): Promise<Address> {
  return recoverTypedDataAddress({ ...typed, signature });
}

/**
 * Submits a signed payment from the relayer and waits for it. When the nonce was already used (someone else relayed
 * the same signed payment first) the earlier Paid event is looked up and returned instead, so a payment is never
 * reported twice or lost.
 */
export async function submitAgentPayment(p: {
  network: string;
  rpcUrl?: string;
  wallet: Address;
  payment: AgentPayment;
  signerSig: Hex;
  cosignerSig: Hex;
  relayerKey: Hex;
}): Promise<{ txHash: Hex; blockNumber: bigint }> {
  const { pub, wallet } = clients(p.network, p.rpcUrl, p.relayerKey);
  const args = [{ ...p.payment, token: getAddress(p.payment.token), to: getAddress(p.payment.to) }, p.signerSig, p.cosignerSig] as const;
  try {
    await pub.simulateContract({ address: p.wallet, abi: agentWalletAbi, functionName: 'pay', args, account: wallet!.account! });
  } catch (e) {
    const used = await pub.readContract({ address: p.wallet, abi: agentWalletAbi, functionName: 'isNonceUsed', args: [p.payment.nonce] });
    if (used) {
      const found = await findPaidEvent(pub, p.wallet, p.payment.nonce);
      if (found) return found;
    }
    throw new AgentWalletChainError(`Payment refused on chain: ${shortRevert(e)}`, 'refused');
  }
  const txHash = await wallet!.writeContract({ address: p.wallet, abi: agentWalletAbi, functionName: 'pay', args, chain: wallet!.chain, account: wallet!.account! });
  const rc = await pub.waitForTransactionReceipt({ hash: txHash, timeout: 60_000 });
  if (rc.status !== 'success') throw new AgentWalletChainError('Payment transaction reverted', 'reverted');
  return { txHash, blockNumber: rc.blockNumber };
}

async function findPaidEvent(pub: ReturnType<typeof createPublicClient>, wallet: Address, nonce: bigint) {
  const latest = await pub.getBlockNumber();
  const from = latest > 50_000n ? latest - 50_000n : 0n;
  const logs = await pub.getContractEvents({ address: wallet, abi: agentWalletAbi, eventName: 'Paid', args: { nonce }, fromBlock: from, toBlock: latest });
  const log = logs[0];
  return log ? { txHash: log.transactionHash as Hex, blockNumber: log.blockNumber as bigint } : null;
}

function shortRevert(e: unknown): string {
  const anyE = e as { shortMessage?: string; message?: string; cause?: { data?: { errorName?: string; args?: unknown[] } } };
  const name = anyE?.cause?.data?.errorName;
  if (name) return `${name}${anyE.cause?.data?.args?.length ? `(${anyE.cause.data.args.map(String).join(', ')})` : ''}`;
  return (anyE?.shortMessage ?? anyE?.message ?? String(e)).slice(0, 200);
}

/** Guardian action from the relayer key (Tendra is the guardian): instant on-chain pause / unpause / revoke. */
export async function guardianAgentAction(p: { network: string; rpcUrl?: string; wallet: Address; action: 'pause' | 'unpause' | 'revoke'; relayerKey: Hex }): Promise<Hex> {
  const { pub, wallet } = clients(p.network, p.rpcUrl, p.relayerKey);
  const txHash = await wallet!.writeContract({ address: p.wallet, abi: agentWalletAbi, functionName: p.action, args: [], chain: wallet!.chain, account: wallet!.account! });
  const rc = await pub.waitForTransactionReceipt({ hash: txHash, timeout: 60_000 });
  if (rc.status !== 'success') throw new AgentWalletChainError(`${p.action} reverted`, 'reverted');
  return txHash;
}

export type OwnerCall =
  | { fn: 'withdraw'; token: Address; to: Address; amount: bigint }
  | { fn: 'setLimits'; limits: AgentWalletLimits }
  | { fn: 'setRecipient'; recipient: Address; allowed: boolean }
  | { fn: 'setExpiry'; expiry: bigint }
  | { fn: 'setCosigner'; cosigner: Address }
  | { fn: 'unpause' }
  | { fn: 'pause' }
  | { fn: 'revoke' };

export function encodeOwnerCall(c: OwnerCall): Hex {
  switch (c.fn) {
    case 'withdraw':
      return encodeFunctionData({ abi: agentWalletAbi, functionName: 'withdraw', args: [getAddress(c.token), getAddress(c.to), c.amount] });
    case 'setLimits':
      return encodeFunctionData({ abi: agentWalletAbi, functionName: 'setLimits', args: [c.limits] });
    case 'setRecipient':
      return encodeFunctionData({ abi: agentWalletAbi, functionName: 'setRecipient', args: [getAddress(c.recipient), c.allowed] });
    case 'setExpiry':
      return encodeFunctionData({ abi: agentWalletAbi, functionName: 'setExpiry', args: [c.expiry] });
    case 'setCosigner':
      return encodeFunctionData({ abi: agentWalletAbi, functionName: 'setCosigner', args: [getAddress(c.cosigner)] });
    default:
      return encodeFunctionData({ abi: agentWalletAbi, functionName: c.fn, args: [] });
  }
}

/** Relays an owner-signed action (`executeAsOwner`). */
export async function relayOwnerAction(p: { network: string; rpcUrl?: string; wallet: Address; data: Hex; deadline: bigint; signature: Hex; relayerKey: Hex }): Promise<Hex> {
  const { pub, wallet } = clients(p.network, p.rpcUrl, p.relayerKey);
  try {
    await pub.simulateContract({ address: p.wallet, abi: agentWalletAbi, functionName: 'executeAsOwner', args: [p.data, p.deadline, p.signature], account: wallet!.account! });
  } catch (e) {
    throw new AgentWalletChainError(`Owner action refused on chain: ${shortRevert(e)}`, 'refused');
  }
  const txHash = await wallet!.writeContract({ address: p.wallet, abi: agentWalletAbi, functionName: 'executeAsOwner', args: [p.data, p.deadline, p.signature], chain: wallet!.chain, account: wallet!.account! });
  const rc = await pub.waitForTransactionReceipt({ hash: txHash, timeout: 60_000 });
  if (rc.status !== 'success') throw new AgentWalletChainError('Owner action reverted', 'reverted');
  return txHash;
}

export interface AgentWalletState {
  deployed: boolean;
  owner: Address | null;
  signer: Address | null;
  ownerNonce: bigint;
  paused: boolean;
  revoked: boolean;
  active: boolean;
  expiry: bigint;
  spent: bigint;
  spentToday: bigint;
  limits: AgentWalletLimits | null;
  balances: Record<string, bigint>;
}

/** Live on-chain state of a wallet plus its balance of each token. */
export async function readAgentWallet(p: { network: string; rpcUrl?: string; wallet: Address; tokens: Address[] }): Promise<AgentWalletState> {
  const { pub } = clients(p.network, p.rpcUrl);
  const balances: Record<string, bigint> = {};
  for (const t of p.tokens) {
    balances[getAddress(t)] = await pub.readContract({ address: getAddress(t), abi: erc20, functionName: 'balanceOf', args: [p.wallet] });
  }
  const code = await pub.getCode({ address: p.wallet });
  if (!code || code === '0x') {
    return { deployed: false, owner: null, signer: null, ownerNonce: 0n, paused: false, revoked: false, active: false, expiry: 0n, spent: 0n, spentToday: 0n, limits: null, balances };
  }
  const r = <T>(functionName: string, args: unknown[] = []) =>
    pub.readContract({ address: p.wallet, abi: agentWalletAbi, functionName: functionName as never, args: args as never }) as Promise<T>;
  const [owner, signer, ownerNonce, paused, revoked, active, expiry, spent, day, limits] = await Promise.all([
    r<Address>('owner'), r<Address>('signer'), r<bigint>('ownerNonce'), r<boolean>('paused'), r<boolean>('revoked'), r<boolean>('active'),
    r<bigint>('expiry'), r<bigint>('spent'), r<bigint>('today'), r<readonly [bigint, bigint, bigint]>('limits'),
  ]);
  const spentToday = await r<bigint>('spentOnDay', [day]);
  return { deployed: true, owner, signer, ownerNonce, paused, revoked, active, expiry, spent, spentToday, limits: { perPayment: limits[0], perDay: limits[1], budget: limits[2] }, balances };
}

/** Decodes the Paid event of a payment transaction (to double check what moved). */
export async function readAgentPaymentReceipt(p: { network: string; rpcUrl?: string; wallet: Address; txHash: Hex }) {
  const { pub } = clients(p.network, p.rpcUrl);
  const rc = await pub.getTransactionReceipt({ hash: p.txHash });
  for (const log of rc.logs) {
    if (getAddress(log.address) !== getAddress(p.wallet)) continue;
    try {
      const ev = decodeEventLog({ abi: agentWalletAbi, data: log.data, topics: log.topics });
      if (ev.eventName === 'Paid') return ev.args as { nonce: bigint; token: Address; to: Address; amount: bigint; ref: Hex; relayer: Address };
    } catch {
      // not ours
    }
  }
  return null;
}

/** Address of a private key (used to derive session-key and relayer addresses). */
export function agentKeyAddress(key: Hex): Address {
  return privateKeyToAccount(key).address;
}

/** Encodes an owner call and its EIP-712 OwnerAction typed data in one go. */
export function agentOwnerAction(p: { chainId: number; wallet: Address; call: OwnerCall; nonce: bigint; deadline: bigint }) {
  const data = encodeOwnerCall(p.call);
  return { data, typedData: agentOwnerActionTypedData({ chainId: p.chainId, wallet: p.wallet, callHash: keccak256(data), nonce: p.nonce, deadline: p.deadline }) };
}

const factoryAdminAbi = parseAbi(['function paymentsPaused() view returns (bool)', 'event PaymentsPausedSet(bool paused)']);

/** Admin monitor: relayer gas balance, the factory's global stop flag and every time it was flipped. */
export async function readAgentPlatform(p: { network: string; rpcUrl?: string; factory?: string; relayer?: string | null }) {
  const { factory } = deployment(p.network, p.factory);
  const { pub } = clients(p.network, p.rpcUrl);
  const relayerBalanceWei = p.relayer ? (await pub.getBalance({ address: getAddress(p.relayer) })).toString() : null;
  const paymentsPaused = await pub.readContract({ address: factory, abi: factoryAdminAbi, functionName: 'paymentsPaused' });
  const latest = await pub.getBlockNumber();
  const logs = await pub.getContractEvents({ address: factory, abi: factoryAdminAbi, eventName: 'PaymentsPausedSet', fromBlock: latest > 5_000_000n ? latest - 5_000_000n : 0n, toBlock: latest });
  return {
    factory,
    relayerBalanceWei,
    paymentsPaused,
    pauseEvents: logs.map((l) => ({ paused: Boolean(l.args.paused), txHash: l.transactionHash as string, blockNumber: String(l.blockNumber) })),
  };
}
