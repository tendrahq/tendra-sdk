export interface WalletConfig {
  rpcUrl: string;
  chain: 'base' | 'ethereum' | 'solana' | 'bsc' | 'arbitrum' | 'robinhood';
  bundlerUrl?: string;
  paymasterUrl?: string;
  /** On-chain ERC-20 contract addresses per supported token for this chain. */
  tokenAddresses?: Partial<Record<'USDC' | 'USDT', string>>;
}

export interface TransferParams {
  to: string;
  amount: bigint;
  token: 'USDC' | 'USDT';
}

export interface PaymentRoute {
  rail: 'usdc' | 'stripe' | 'card';
  cost: number;
  speed: 'instant' | 'fast' | 'standard';
  available: boolean;
}

export interface UserOperation {
  sender: string;
  nonce: bigint;
  callData: string;
  callGasLimit: bigint;
  verificationGasLimit: bigint;
  preVerificationGas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  signature: string;
}
