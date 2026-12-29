// Real ERC-4337 (account-abstraction) plumbing for the Tendra embedded wallet
// (Phase 2 — gasless / bundler-sponsored sends).
//
// This module is intentionally NOT re-exported from the package index — it is
// consumed internally by AccountAbstractionWallet (wallet.ts) so the public
// surface stays a single class. It uses viem's first-party `viem/account-
// abstraction` module (no bespoke UserOperation builder) so the flow is the
// audited viem implementation, not a fragile hand-rolled one.
//
// SECURITY: the owner private key is passed in transiently and used only to
// construct a viem LocalAccount for signing. It is never logged, serialized,
// returned, or persisted here.

import {
  createPublicClient,
  http,
  encodeFunctionData,
  erc20Abi,
  type Chain,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  createBundlerClient,
  createPaymasterClient,
  toCoinbaseSmartAccount,
} from 'viem/account-abstraction';

/** Everything the gasless path needs to build a smart account + bundler. */
export interface GaslessConfig {
  /** viem Chain the smart account + bundler operate on. */
  chain: Chain;
  /** Execution-layer RPC URL (used by the public client / gas estimation). */
  rpcUrl: string;
  /** ERC-4337 bundler RPC URL (eth_sendUserOperation). REQUIRED for gasless. */
  bundlerUrl: string;
  /** Optional paymaster RPC URL — when set, gas is sponsored (truly gasless). */
  paymasterUrl?: string;
  /** Owner EOA private key (0x-prefixed). Transient — never stored/logged here. */
  ownerKey: Hex;
}

/** Result of a real gasless ERC-20 transfer submitted as a UserOperation. */
export interface GaslessSendResult {
  /** ERC-4337 UserOperation hash returned by the bundler. */
  userOpHash: Hex;
  /** REAL on-chain transaction hash the bundler settled the UserOp in. */
  transactionHash: Hex;
  /**
   * The ERC-4337 smart-account address the transfer originates FROM. This is a
   * counterfactual account controlled by the owner EOA and is DIFFERENT from the
   * owner EOA address — the tokens are moved from this smart account, so it (not
   * the EOA) must hold the balance.
   */
  sender: Hex;
  /** True when a paymaster sponsored gas (no native gas required from anyone). */
  sponsored: boolean;
}

/**
 * Builds the Coinbase Smart Account (owner = the provided EOA key) and a bundler
 * client bound to it. When `paymasterUrl` is set, a paymaster client is attached
 * so the UserOperation is gas-sponsored. Coinbase Smart Account uses EntryPoint
 * v0.6 — the factory/entrypoint are baked into viem's implementation, so no
 * entrypoint/factory address needs to be supplied by the caller.
 */
async function buildAccountAndBundler(cfg: GaslessConfig) {
  const publicClient = createPublicClient({ chain: cfg.chain, transport: http(cfg.rpcUrl) });
  const owner = privateKeyToAccount(cfg.ownerKey);

  const account = await toCoinbaseSmartAccount({
    client: publicClient,
    owners: [owner],
    version: '1.1',
  });

  const paymaster = cfg.paymasterUrl
    ? createPaymasterClient({ transport: http(cfg.paymasterUrl) })
    : undefined;

  const bundlerClient = createBundlerClient({
    account,
    client: publicClient,
    chain: cfg.chain,
    transport: http(cfg.bundlerUrl),
    ...(paymaster ? { paymaster } : {}),
  });

  return { account, bundlerClient, sponsored: Boolean(paymaster) };
}

/**
 * Derives the counterfactual ERC-4337 smart-account address for the owner key on
 * this chain WITHOUT sending anything (no bundler required). Callers use this to
 * show the address that must be funded for gasless sends. Requires only the RPC.
 */
export async function deriveSmartAccountAddress(
  cfg: Pick<GaslessConfig, 'chain' | 'rpcUrl' | 'ownerKey'>,
): Promise<Hex> {
  const publicClient = createPublicClient({ chain: cfg.chain, transport: http(cfg.rpcUrl) });
  const owner = privateKeyToAccount(cfg.ownerKey);
  const account = await toCoinbaseSmartAccount({
    client: publicClient,
    owners: [owner],
    version: '1.1',
  });
  return account.address;
}

/**
 * Submits a REAL gasless ERC-20 transfer as an ERC-4337 UserOperation via the
 * bundler, waits for the receipt, and returns the ACTUAL on-chain tx hash. No
 * value is fabricated: if the bundler rejects the op, or the op reverts on-chain
 * (`receipt.success === false`), this throws — it never reports fake success.
 */
export async function sendGaslessErc20Transfer(
  cfg: GaslessConfig,
  params: { tokenAddress: Hex; to: Hex; amount: bigint },
): Promise<GaslessSendResult> {
  const { account, bundlerClient, sponsored } = await buildAccountAndBundler(cfg);

  const data = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'transfer',
    args: [params.to, params.amount],
  });

  // account is bound to the client, so `sendUserOperation` uses it implicitly.
  const userOpHash = await bundlerClient.sendUserOperation({
    calls: [{ to: params.tokenAddress, data }],
  });

  const receipt = await bundlerClient.waitForUserOperationReceipt({ hash: userOpHash });
  if (!receipt.success) {
    throw new Error(
      `Gasless ERC-20 transfer reverted on-chain (userOpHash ${userOpHash}). No funds moved.`,
    );
  }

  return {
    userOpHash,
    transactionHash: receipt.receipt.transactionHash,
    sender: account.address,
    sponsored,
  };
}

/**
 * Produces a REAL ERC-4337 signature for a UserOperation whose `callData` is the
 * provided value. The op is prepared through the bundler (nonce, gas, and — when
 * configured — paymaster fields) and signed by the smart account's owner key. A
 * valid 4337 signature cannot be produced without these fields, which is why a
 * bundler is required; this never returns a placeholder/fake signature.
 */
export async function signUserOp(cfg: GaslessConfig, callData: Hex): Promise<Hex> {
  const { account, bundlerClient } = await buildAccountAndBundler(cfg);
  const userOperation = await bundlerClient.prepareUserOperation({ account, callData });
  return account.signUserOperation(userOperation);
}
