import {
  createPublicClient,
  http,
  erc20Abi,
  type PublicClient,
  type HttpTransport,
  type Hex,
  type Chain,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { base, mainnet, bsc } from 'viem/chains';
import type { WalletConfig, TransferParams } from './types';
import { getToken } from './tokens';
import { robinhood } from './rpc';
import {
  sendGaslessErc20Transfer,
  signUserOp,
  deriveSmartAccountAddress,
  type GaslessConfig,
  type GaslessSendResult,
} from './aa';

/**
 * Supported EVM networks for the Tendra embedded wallet (Phase 1 EOA path).
 * Solana is intentionally excluded here — it is not EVM and is handled by the
 * dedicated Solana verifier/settlement path, not this secp256k1 EOA wallet.
 */
const VIEM_CHAINS: Record<string, Chain> = {
  base,
  ethereum: mainnet,
  bsc,
  robinhood,
};

/** Native gas-token symbol per supported chain. */
const NATIVE_SYMBOL: Record<string, string> = {
  base: 'ETH',
  ethereum: 'ETH',
  bsc: 'BNB',
  robinhood: 'ETH',
};

/**
 * viem public client bound to the configured chain/transport. The chain is now
 * selected at construction time from {@link VIEM_CHAINS} instead of being
 * hardcoded to Base, so a single wallet class serves Base / Ethereum / BSC.
 */
type ChainPublicClient = PublicClient<HttpTransport, Chain>;

export class AccountAbstractionWallet {
  private readonly client: ChainPublicClient;
  private readonly chain: Chain;
  private readonly config: WalletConfig;
  private privateKey: Hex | null = null;
  private address: Hex | null = null;

  constructor(config: WalletConfig) {
    this.config = config;
    const chain = VIEM_CHAINS[config.chain];
    if (!chain) {
      throw new Error(`Unsupported EVM chain for embedded wallet: ${config.chain}`);
    }
    this.chain = chain;
    this.client = createPublicClient({
      chain,
      transport: http(config.rpcUrl),
    }) as ChainPublicClient;
  }

  /**
   * Derives a real EOA address from a freshly generated secp256k1 private key.
   * The key is held in-memory only for the lifetime of this wallet instance and
   * is never logged or serialized; callers are responsible for encrypting and
   * persisting it (AES-256-GCM at rest) if they need a durable signer.
   */
  async createWallet(privateKey?: Hex): Promise<string> {
    this.privateKey = privateKey ?? generatePrivateKey();
    this.address = privateKeyToAccount(this.privateKey).address;
    return this.address;
  }

  /**
   * Attach an existing on-chain address for READ-ONLY use (balance reads). No
   * private key is associated, so signing/transfer is unavailable until
   * {@link createWallet} is called with the corresponding key.
   */
  attachAddress(address: string): void {
    this.address = address as Hex;
  }

  getAddress(): string | null {
    return this.address;
  }

  /**
   * Resolves the ERC-20 contract address for `token` on this wallet's chain —
   * from an explicit per-token override in config first, then the shared
   * TOKEN_REGISTRY. Returns null when the token is unknown on this chain.
   */
  private resolveTokenAddress(token: 'USDC' | 'USDT'): Hex | null {
    const override = this.config.tokenAddresses?.[token];
    if (override) return override as Hex;
    const info = getToken(this.config.chain, token);
    return info ? (info.address as Hex) : null;
  }

  /**
   * Reads the wallet's REAL on-chain ERC-20 balance (base units, i.e. the raw
   * integer with the token's decimals applied) via `balanceOf(address)`. Throws
   * if the wallet has no address or the token is not configured on this chain.
   */
  async getBalance(token: 'USDC' | 'USDT'): Promise<bigint> {
    if (!this.address) throw new Error('Wallet not created');
    const tokenAddress = this.resolveTokenAddress(token);
    if (!tokenAddress) {
      throw new Error(`No token contract configured for ${token} on ${this.config.chain}`);
    }
    return this.client.readContract({
      address: tokenAddress,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [this.address],
    });
  }

  /** Reads the wallet's native gas-token balance (wei) on this chain. */
  async getNativeBalance(): Promise<{ raw: bigint; symbol: string }> {
    if (!this.address) throw new Error('Wallet not created');
    const raw = await this.client.getBalance({ address: this.address });
    return { raw, symbol: NATIVE_SYMBOL[this.config.chain] ?? 'ETH' };
  }

  async transfer(params: TransferParams): Promise<string> {
    if (!this.address || !this.privateKey) throw new Error('Wallet not created');

    // Submit a real ERC-20 transfer on-chain and return the actual tx hash.
    // No hash is fabricated: if the chain submission fails, the error propagates.
    const { createWalletClient } = await import('viem');
    const account = privateKeyToAccount(this.privateKey);
    const walletClient = createWalletClient({
      account,
      chain: this.chain,
      transport: http(this.config.rpcUrl),
    });

    const tokenAddress = this.resolveTokenAddress(params.token);
    if (!tokenAddress) {
      throw new Error(`No token contract configured for ${params.token} on ${this.config.chain}`);
    }

    return walletClient.writeContract({
      address: tokenAddress,
      abi: erc20Abi,
      functionName: 'transfer',
      args: [params.to as Hex, params.amount],
    });
  }

  // ───────────────────────── Phase 2: gasless (ERC-4337) ─────────────────────
  //
  // Gasless sends are ENV-GATED: they require a bundler URL (and, for true
  // sponsorship, a paymaster URL) in the wallet config. When unconfigured the
  // gasless methods FAIL-CLOSED with a clear message — the caller (the API) is
  // responsible for falling back to the Phase-1 EOA {@link transfer} path.
  //
  // IMPORTANT: gasless sends originate from the ERC-4337 SMART ACCOUNT derived
  // from the owner key (see {@link getSmartAccountAddress}), NOT from the owner
  // EOA address. That smart account — not the EOA — must hold the tokens.

  /** True when this wallet can perform gasless sends (bundler + owner key set). */
  isGaslessConfigured(): boolean {
    return Boolean(this.config.bundlerUrl) && this.privateKey !== null;
  }

  /**
   * Assembles the {@link GaslessConfig} for the AA path, failing-closed if the
   * owner key or bundler URL is missing. The owner key is read transiently from
   * in-memory state and never logged or serialized.
   */
  private requireGaslessConfig(): GaslessConfig {
    if (!this.privateKey || !this.address) {
      throw new Error('Wallet not created: an owner signing key is required for gasless sends.');
    }
    if (!this.config.bundlerUrl) {
      throw new Error(
        `Gasless (ERC-4337) is not configured for ${this.config.chain}: a bundler URL is required.`,
      );
    }
    return {
      chain: this.chain,
      rpcUrl: this.config.rpcUrl,
      bundlerUrl: this.config.bundlerUrl,
      paymasterUrl: this.config.paymasterUrl,
      ownerKey: this.privateKey,
    };
  }

  /**
   * The counterfactual ERC-4337 smart-account address controlled by this
   * wallet's owner key. Gasless sends move tokens FROM this address (distinct
   * from the owner EOA {@link getAddress}), so it is the address that must be
   * funded for gasless transfers. Requires the owner key but NOT a bundler.
   */
  async getSmartAccountAddress(): Promise<string> {
    if (!this.privateKey) {
      throw new Error('Wallet not created: an owner key is required to derive the smart account.');
    }
    return deriveSmartAccountAddress({
      chain: this.chain,
      rpcUrl: this.config.rpcUrl,
      ownerKey: this.privateKey,
    });
  }

  /**
   * Sends a REAL gasless ERC-20 transfer as an ERC-4337 UserOperation via the
   * configured bundler (gas sponsored by the paymaster when configured), waits
   * for the receipt, and returns the ACTUAL on-chain tx hash plus the userOp
   * hash and the smart-account sender. Fails-closed when gasless is unconfigured
   * and throws (never fabricates a hash) if the op reverts.
   */
  async sendGasless(params: TransferParams): Promise<GaslessSendResult> {
    const cfg = this.requireGaslessConfig();
    const tokenAddress = this.resolveTokenAddress(params.token);
    if (!tokenAddress) {
      throw new Error(`No token contract configured for ${params.token} on ${this.config.chain}`);
    }
    return sendGaslessErc20Transfer(cfg, {
      tokenAddress,
      to: params.to as Hex,
      amount: params.amount,
    });
  }

  /**
   * Real ERC-4337 UserOperation signing. Prepares the op through the bundler
   * (nonce/gas/paymaster) and signs it with the owner key via the viem smart
   * account — no fabricated signature. Requires bundler configuration; fails-
   * closed otherwise.
   */
  async signUserOperation(callData: string): Promise<string> {
    const cfg = this.requireGaslessConfig();
    return signUserOp(cfg, callData as Hex);
  }
}
