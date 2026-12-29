import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  sendAndConfirmTransaction,
  type Commitment,
  type Finality,
  type TransactionInstruction,
} from '@solana/web3.js';
import {
  createAssociatedTokenAccountInstruction,
  createTransferCheckedInstruction,
  getAccount,
  getAssociatedTokenAddress,
  getMint,
  TokenAccountNotFoundError,
  TokenInvalidAccountOwnerError,
} from '@solana/spl-token';

// OUTBOUND Solana SPL-token settlement (x402 refunds + merchant payouts).
//
// Solana wallets are ed25519 keypairs (base58 secret keys) — the platform's EVM
// secp256k1 hot-wallet key CANNOT sign here, so Solana settlement uses its OWN
// encrypted hot keypair (decrypted transiently by the API before calling in).
//
// SECURITY: the base58 secret key passed in is used ONLY to build an in-memory
// Keypair for signing. It is NEVER logged, serialized, returned, or embedded in
// an error message. Callers must treat it as transient.

// Base58 alphabet (Bitcoin/Solana). No 0, O, I, or l.
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP: Record<string, number> = (() => {
  const m: Record<string, number> = {};
  for (let i = 0; i < BASE58_ALPHABET.length; i += 1) m[BASE58_ALPHABET[i]!] = i;
  return m;
})();

/**
 * Decode a base58 string to bytes (leading '1's map to leading zero bytes).
 * Dependency-free so we never pull in a base58 lib. Throws on any non-base58
 * character (fail-closed) — a malformed secret key or address must not silently
 * decode to garbage.
 */
function decodeBase58(input: string): Uint8Array {
  if (typeof input !== 'string' || input.length === 0) {
    throw new Error('Invalid base58 string');
  }
  const bytes: number[] = [0];
  for (const ch of input) {
    const value = BASE58_MAP[ch];
    if (value === undefined) {
      throw new Error('Invalid base58 character');
    }
    let carry = value;
    for (let j = 0; j < bytes.length; j += 1) {
      carry += bytes[j]! * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  // Preserve leading zero bytes (encoded as leading '1's).
  for (let k = 0; k < input.length && input[k] === '1'; k += 1) {
    bytes.push(0);
  }
  return Uint8Array.from(bytes.reverse());
}

/** Build a signing Keypair from a base58-encoded ed25519 secret key. */
function keypairFromBase58(secretKeyBase58: string): Keypair {
  if (typeof secretKeyBase58 !== 'string' || secretKeyBase58.trim().length === 0) {
    throw new Error('A Solana secret key (base58) is required.');
  }
  let secret: Uint8Array;
  try {
    secret = decodeBase58(secretKeyBase58.trim());
  } catch {
    // Never echo the key material in the error.
    throw new Error('Malformed Solana secret key (not valid base58).');
  }
  // ed25519 secret keys are 64 bytes (32-byte seed + 32-byte public key).
  if (secret.length !== 64) {
    throw new Error('Malformed Solana secret key (expected 64 bytes).');
  }
  try {
    return Keypair.fromSecretKey(secret);
  } catch {
    throw new Error('Invalid Solana secret key.');
  }
}

/**
 * Derive the base58 public address for a base58 ed25519 secret key. Returns ONLY
 * the (public) address — used by the API to sanity-check the decrypted hot key
 * matches the configured SOLANA_SETTLEMENT_ADDRESS before any funds move. The
 * secret key is never logged or returned.
 */
export function solanaAddressFromSecretKey(secretKeyBase58: string): string {
  return keypairFromBase58(secretKeyBase58).publicKey.toBase58();
}

export interface SendSolanaSplTokenParams {
  /** JSON-RPC URL for the Solana cluster. */
  rpcUrl: string;
  /** Sender (platform hot wallet) ed25519 secret key, base58-encoded. Transient. */
  secretKeyBase58: string;
  /** SPL mint address (base58) of the asset being sent. */
  mint: string;
  /** Destination owner address (base58) — the refund/payout recipient. */
  to: string;
  /** Amount in the token's on-chain base units. Must be a positive integer. */
  amountBaseUnits: bigint;
  /**
   * Commitment the transfer must reach before we return. 'confirmed' (default)
   * or 'finalized'. Also used for the pre-flight account reads.
   */
  requiredCommitment?: Finality;
  /**
   * When set, the address derived from `secretKeyBase58` MUST equal this value
   * or the send is refused (defence-in-depth against a mis-provisioned key).
   */
  expectedSenderAddress?: string;
}

export interface SendSolanaSplTokenResult {
  /** The real on-chain transaction signature (base58). */
  signature: string;
}

/**
 * Submit a REAL SPL-token transfer of `amountBaseUnits` of `mint` from the
 * platform hot wallet to `to` on Solana, confirming at the required commitment
 * and returning the actual transaction signature.
 *
 * Behaviour:
 *  - Builds the sender Keypair from the base58 secret key (transient, never
 *    logged).
 *  - Reads the mint to obtain decimals and uses `transferChecked` (guards the
 *    mint + decimals on-chain).
 *  - Derives the source + destination associated token accounts; creates the
 *    destination ATA in the SAME transaction if it does not exist (idempotent —
 *    a concurrent creation just makes the instruction a no-op / the tx retries).
 *  - Fails-closed on every invalid input, a missing source token account
 *    (nothing to send), or a signer/config mismatch — no signature is ever
 *    fabricated; a submission failure propagates to the caller.
 */
export async function sendSolanaSplToken(
  params: SendSolanaSplTokenParams,
): Promise<SendSolanaSplTokenResult> {
  const { rpcUrl, secretKeyBase58, mint, to, amountBaseUnits } = params;
  const finality: Finality = params.requiredCommitment ?? 'confirmed';
  const commitment: Commitment = finality;

  if (!rpcUrl || typeof rpcUrl !== 'string') {
    throw new Error('A Solana RPC URL is required.');
  }
  if (typeof amountBaseUnits !== 'bigint' || amountBaseUnits <= 0n) {
    throw new Error('Solana settlement amount must be a positive integer (base units).');
  }

  let mintPk: PublicKey;
  let destOwnerPk: PublicKey;
  try {
    mintPk = new PublicKey(mint);
  } catch {
    throw new Error('A valid SPL mint address is required.');
  }
  try {
    destOwnerPk = new PublicKey(to);
  } catch {
    throw new Error('A valid destination Solana address is required.');
  }

  const sender = keypairFromBase58(secretKeyBase58);

  // Defence-in-depth: refuse if the decrypted key does not match the configured
  // settlement address. Addresses are public — safe to surface in the error.
  if (params.expectedSenderAddress && params.expectedSenderAddress.trim()) {
    const derived = sender.publicKey.toBase58();
    if (derived !== params.expectedSenderAddress.trim()) {
      throw new Error(
        `Solana settlement signer mismatch: derived ${derived} != configured ${params.expectedSenderAddress}.`,
      );
    }
  }

  const connection = new Connection(rpcUrl, commitment);

  // Decimals come from the on-chain mint so transferChecked can enforce them.
  const mintInfo = await getMint(connection, mintPk, commitment);
  const decimals = mintInfo.decimals;

  const sourceAta = await getAssociatedTokenAddress(mintPk, sender.publicKey);
  const destAta = await getAssociatedTokenAddress(mintPk, destOwnerPk);

  // The source token account MUST exist and be owned by the sender — otherwise
  // there is nothing to send. Fail-closed with a clear (key-free) error.
  try {
    await getAccount(connection, sourceAta, commitment);
  } catch (err) {
    if (err instanceof TokenAccountNotFoundError || err instanceof TokenInvalidAccountOwnerError) {
      throw new Error('Solana settlement wallet has no token account for this asset (insufficient balance).');
    }
    throw err;
  }

  const instructions: TransactionInstruction[] = [];

  // Create the destination ATA if it does not already exist (idempotent).
  let destExists = true;
  try {
    await getAccount(connection, destAta, commitment);
  } catch (err) {
    if (err instanceof TokenAccountNotFoundError || err instanceof TokenInvalidAccountOwnerError) {
      destExists = false;
    } else {
      throw err;
    }
  }
  if (!destExists) {
    instructions.push(
      createAssociatedTokenAccountInstruction(
        sender.publicKey, // payer (rent)
        destAta,
        destOwnerPk, // owner
        mintPk,
      ),
    );
  }

  instructions.push(
    createTransferCheckedInstruction(
      sourceAta,
      mintPk,
      destAta,
      sender.publicKey, // authority
      amountBaseUnits,
      decimals,
    ),
  );

  const transaction = new Transaction().add(...instructions);

  // sendAndConfirmTransaction signs, submits, and blocks until the tx reaches
  // the required commitment. Any failure throws — we never return a fake sig.
  const signature = await sendAndConfirmTransaction(connection, transaction, [sender], {
    commitment: finality,
  });

  return { signature };
}
