export interface ResourceInfo {
  url: string;
  description?: string;
  mimeType?: string;
}

export interface PaymentRequirements {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: Record<string, unknown>;
}

export interface PaymentRequired {
  x402Version: number;
  resource: ResourceInfo;
  accepts: PaymentRequirements[];
}

export interface X402PayRequest {
  resource: string;
  txHash: string;
  network: string;
  amount: string;
  payerAddress: string;
}

export interface X402PayResponse {
  x402Version: number;
  receiptToken: string;
  expiresAt: string;
  resource: string;
}

export interface X402VerifyRequest {
  receiptToken: string;
}

export interface X402RefundRequest {
  receiptToken: string;
  reason?: string;
}

export interface X402RefundResponse {
  status: string;
  receiptToken: string;
  amount?: string;
  /** The on-chain refund transaction. */
  refundTxHash?: string;
  reason?: string | null;
}

export interface X402VerifyResponse {
  valid: boolean;
  x402Version: number;
  resource?: string;
  expiresAt?: string;
  payer?: string;
  amount?: string;
}

export interface X402StatusResponse {
  /** "tendra" (was "gullypay" before 2026-12-20; old ids are listed in facilitatorAliases). */
  facilitator: string;
  /** Earlier ids of this facilitator, so a client that compared the old id can still match. */
  facilitatorAliases?: string[];
  x402Version: number;
  supportedSchemes: string[];
  supportedNetworks: string[];
  supportedAssets: string[];
  /** Per-network metadata (chain id, RPC, explorer, accepted assets) for networks that need it. */
  networks?: Record<string, {
    network: string;
    chainId: number;
    caip2: string;
    name: string;
    rpcUrl: string;
    explorer: string;
    txUrlTemplate: string;
    assets: Record<string, { native: boolean; address: string | null; decimals: number }>;
  }>;
}

export interface X402ClientConfig {
  /** Facilitator API base. Default https://tendrahq.xyz/api */
  facilitatorUrl?: string;
  apiKey?: string;
  /** Which `accepts` entry `fetchWithPayment` puts first. Default 'endpoint' (the endpoint's own network). */
  preferSettlement?: 'endpoint';
}
