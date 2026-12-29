/**
 * @tendra/pay/wallet: account-abstraction wallets, the payment router, the token registry, EVM verification and
 * sends, the treasury vault and agent wallet contract helpers. Peer dependency: viem.
 * The Solana helpers are in @tendra/pay/solana (peer dependencies @solana/web3.js + @solana/spl-token), so EVM-only
 * apps never need the Solana packages installed.
 * Mirrors the staged wallet-sdk index minus the Solana modules; test/entries.test.ts fails if the two drift.
 */
export { AccountAbstractionWallet } from '../lib/wallet-sdk/src/wallet';
export { PaymentRouter } from '../lib/wallet-sdk/src/router';
export type { WalletConfig, PaymentRoute, TransferParams } from '../lib/wallet-sdk/src/types';
export { verifyStablecoinPayment, isNativeAsset, DEFAULT_CONFIRMATIONS } from '../lib/wallet-sdk/src/x402-verify';
export type { StablecoinVerifyParams, StablecoinVerifyResult } from '../lib/wallet-sdk/src/x402-verify';
export { TOKEN_REGISTRY, getToken } from '../lib/wallet-sdk/src/tokens';
export type { TokenInfo } from '../lib/wallet-sdk/src/tokens';
export {
  robinhood,
  EVM_CHAINS,
  NATIVE_SYMBOL,
  DEFAULT_RPCS,
  resolveRpcUrls,
  evmFallbackTransport,
} from '../lib/wallet-sdk/src/rpc';
export {
  signEvmTransfer,
  broadcastSignedEvmTransaction,
  getEvmTransactionStatus,
  getEvmBalances,
  readAggregatorPrice,
  evmAddressFromPrivateKey,
  EvmSendError,
} from '../lib/wallet-sdk/src/evm-send';
export type { SignEvmTransferParams, SignedEvmTransfer, EvmTxStatus } from '../lib/wallet-sdk/src/evm-send';
export {
  TREASURY_VAULT_ABI,
  TreasuryVaultError,
  readTreasuryVault,
  previewTreasuryVault,
  readTreasuryRequest,
  writeTreasuryVault,
  readTreasuryReceipt,
  findTreasuryFulfilment,
} from '../lib/wallet-sdk/src/treasury-vault';
export type { TreasuryVaultState, TreasuryWrite, TreasuryWriteResult } from '../lib/wallet-sdk/src/treasury-vault';
export {
  AGENT_WALLET_DEPLOYMENTS,
  agentWalletAbi,
  agentWalletFactoryAbi,
  predictAgentWallet,
  deployAgentWallet,
  agentPaymentTypedData,
  agentOwnerActionTypedData,
  signAgentPayment,
  signAgentOwnerAction,
  recoverAgentPaymentSigner,
  submitAgentPayment,
  guardianAgentAction,
  encodeOwnerCall,
  relayOwnerAction,
  readAgentWallet,
  readAgentPaymentReceipt,
  agentKeyAddress,
  agentOwnerAction,
  readAgentPlatform,
  AgentWalletChainError,
} from '../lib/wallet-sdk/src/agent-wallet';
export type { AgentWalletConfig, AgentWalletLimits, AgentPayment, AgentWalletState, OwnerCall } from '../lib/wallet-sdk/src/agent-wallet';
