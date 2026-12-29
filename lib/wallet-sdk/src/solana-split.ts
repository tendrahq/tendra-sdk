import {
  ComputeBudgetProgram, PublicKey, Transaction, TransactionInstruction, VersionedTransaction,
  type Connection, type VersionedTransactionResponse,
} from '@solana/web3.js';
import {
  AccountLayout, AccountState, MintLayout, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction, getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import type { UnverifiedTxState } from './x402-verify';

/**
 * One payment shared out to several people on Solana, with no program of ours: a single transaction with one exact
 * token transfer per recipient plus the fee. A Solana transaction is all or nothing, so either everybody is paid or
 * nobody is. Every transfer carries the payment's reference (an account key only this payment uses), and the settle step
 * reads the transfers back from the chain: all of them, in the exact amounts, to the right accounts, with that reference.
 */
export interface SolanaSplitLeg {
  /** The person's wallet (not a token account). */
  owner: string;
  amount: bigint;
}

/** Wallets one payment can reach (recipients + merchant + fee) when every one of them still needs a token account. */
export const SOLANA_SPLIT_MAX_OWNERS = 7;
/** Solana's packet limit for one transaction, signatures included. */
const TX_LIMIT = 1232;
const RENT_FALLBACK = 2_039_280;
const TRANSFER = 3;
const TRANSFER_CHECKED = 12;

export type SolanaSplitErrorCode =
  | 'bad_address' | 'bad_mint' | 'too_many' | 'not_a_wallet' | 'account_frozen' | 'account_taken' | 'no_account' | 'no_balance' | 'no_sol' | 'simulation' | 'unreadable' | 'bad_signature' | 'changed';

export class SolanaSplitError extends Error {
  constructor(readonly code: SolanaSplitErrorCode, message: string) { super(message); this.name = 'SolanaSplitError'; }
}

const key = (v: string, what: string): PublicKey => {
  try { return new PublicKey(v); } catch { throw new SolanaSplitError('bad_address', `${what} is not a Solana address`); }
};

/** One transfer per wallet: two shares of the same person become one, zero amounts disappear. Order kept. */
export function mergeSolanaLegs(legs: readonly SolanaSplitLeg[]): SolanaSplitLeg[] {
  const by = new Map<string, bigint>();
  for (const l of legs) if (l.amount > 0n) by.set(l.owner, (by.get(l.owner) ?? 0n) + l.amount);
  return [...by].map(([owner, amount]) => ({ owner, amount }));
}

/** Refuse addresses that money could be lost on: programs, token accounts, mints. An address nobody has used yet is fine. */
export async function checkSolanaOwners(connection: Connection, owners: readonly string[], trusted: readonly string[] = []): Promise<void> {
  const keys = owners.map((o) => key(o, o));
  const infos = await connection.getMultipleAccountsInfo(keys).catch(() => { throw new SolanaSplitError('unreadable', 'Solana could not be read'); });
  infos.forEach((info, i) => {
    if (!info) {
      // Off the curve and unused: no private key can exist for it, and no program has claimed it.
      // `trusted`: an address of our own that is a program-derived vault (a Squads vault is off the curve by design).
      if (!PublicKey.isOnCurve(keys[i]!.toBytes()) && !trusted.includes(owners[i]!)) throw new SolanaSplitError('not_a_wallet', `${owners[i]} is not a wallet`);
      return;
    }
    if (info.executable) throw new SolanaSplitError('not_a_wallet', `${owners[i]} is a program, not a wallet`);
    if (info.owner.equals(TOKEN_PROGRAM_ID) || info.owner.equals(TOKEN_2022_PROGRAM_ID)) {
      throw new SolanaSplitError('not_a_wallet', `${owners[i]} is a token account or a token, not a wallet: use the wallet address`);
    }
  });
}

export interface BuildSolanaSplitParams {
  connection: Connection;
  payer: string;
  legs: readonly SolanaSplitLeg[];
  reference: string;
  mint: string;
  decimals: number;
  /** Our own vault addresses that may be off the curve and still unused (see checkSolanaOwners). */
  trustedOwners?: readonly string[];
  /** Refuse instead of letting the payer pay for a recipient's missing token account. */
  refuseNewAccounts?: boolean;
  /** Price per compute unit in micro-lamports, so a busy network still takes the payment. Default 0. */
  priorityMicroLamports?: number;
}

export interface BuiltSolanaSplit {
  /** Unsigned transaction, base64. */
  transaction: string;
  /** Wallets that had no account for this token: the payer pays their one-time deposit. */
  newAccounts: string[];
  rentLamports: number;
  feeLamports: number;
  lastValidBlockHeight: number;
}

export async function buildSolanaSplit(p: BuildSolanaSplitParams): Promise<BuiltSolanaSplit> {
  const { connection } = p;
  const payer = key(p.payer, 'The paying wallet');
  if (!PublicKey.isOnCurve(payer.toBytes())) throw new SolanaSplitError('bad_address', 'The paying wallet cannot sign');
  const mint = key(p.mint, 'The token');
  const reference = key(p.reference, 'The reference');
  const legs = mergeSolanaLegs(p.legs);
  if (!legs.length) throw new SolanaSplitError('bad_address', 'Nothing to pay');
  if (legs.length > SOLANA_SPLIT_MAX_OWNERS) throw new SolanaSplitError('too_many', `At most ${SOLANA_SPLIT_MAX_OWNERS} wallets fit in one Solana payment`);
  const owners = legs.map((l) => key(l.owner, l.owner));
  await checkSolanaOwners(connection, legs.map((l) => l.owner), p.trustedOwners ?? []);

  const source = getAssociatedTokenAddressSync(mint, payer, false, TOKEN_PROGRAM_ID);
  const dests = owners.map((o) => getAssociatedTokenAddressSync(mint, o, true, TOKEN_PROGRAM_ID));
  const read = async <T>(f: () => Promise<T>): Promise<T> => { try { return await f(); } catch { throw new SolanaSplitError('unreadable', 'Solana could not be read'); } };
  const [mintInfo, sourceInfo, ...destInfos] = await read(() => connection.getMultipleAccountsInfo([mint, source, ...dests], 'confirmed'));
  // The classic token program only: Token-2022 tokens can take a cut of a transfer or run code on it.
  if (!mintInfo || !mintInfo.owner.equals(TOKEN_PROGRAM_ID) || MintLayout.decode(mintInfo.data).decimals !== p.decimals) {
    throw new SolanaSplitError('bad_mint', 'This token cannot be used for split payments');
  }
  const total = legs.reduce((n, l) => n + l.amount, 0n);
  if (!sourceInfo || AccountLayout.decode(sourceInfo.data).amount < total) throw new SolanaSplitError('no_balance', 'This wallet does not hold enough of the token');

  const newAccounts: string[] = [];
  const units = 30_000 + legs.length * 40_000;
  const price = Math.max(0, Math.trunc(p.priorityMicroLamports ?? 0));
  const ixs: TransactionInstruction[] = [ComputeBudgetProgram.setComputeUnitLimit({ units })];
  if (price) ixs.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }));
  destInfos.forEach((info, i) => {
    if (!info) {
      if (p.refuseNewAccounts) throw new SolanaSplitError('no_account', `${legs[i]!.owner} has no account for this token yet`);
      newAccounts.push(legs[i]!.owner);
      ixs.push(createAssociatedTokenAccountIdempotentInstruction(payer, dests[i]!, owners[i]!, mint, TOKEN_PROGRAM_ID));
      return;
    }
    const a = info.owner.equals(TOKEN_PROGRAM_ID) ? AccountLayout.decode(info.data) : null;
    if (!a || !a.owner.equals(owners[i]!)) throw new SolanaSplitError('account_taken', `The token account of ${legs[i]!.owner} belongs to somebody else`);
    if (a.state === AccountState.Frozen) throw new SolanaSplitError('account_frozen', `The token account of ${legs[i]!.owner} is frozen`);
  });
  legs.forEach((l, i) => {
    const ix = createTransferCheckedInstruction(source, mint, dests[i]!, payer, l.amount, p.decimals, [], TOKEN_PROGRAM_ID);
    // Read-only and not a signer: the token program ignores it, the settle step finds the payment by it.
    ix.keys.push({ pubkey: reference, isSigner: false, isWritable: false });
    ixs.push(ix);
  });

  const { blockhash, lastValidBlockHeight } = await read(() => connection.getLatestBlockhash('confirmed'));
  const tx = new Transaction({ feePayer: payer, blockhash, lastValidBlockHeight }).add(...ixs);
  let raw: Uint8Array;
  try {
    raw = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  } catch {
    throw new SolanaSplitError('too_many', 'This payment does not fit in one Solana transaction');
  }
  if (raw.length > TX_LIMIT) throw new SolanaSplitError('too_many', 'This payment does not fit in one Solana transaction');

  const rentEach = newAccounts.length ? await connection.getMinimumBalanceForRentExemption(AccountLayout.span).catch(() => RENT_FALLBACK) : 0;
  const rentLamports = rentEach * newAccounts.length;
  const feeLamports = 5_000 + Math.ceil((units * price) / 1_000_000);
  const sol = await read(() => connection.getBalance(payer, 'confirmed'));
  if (sol < rentLamports + feeLamports) {
    throw new SolanaSplitError('no_sol', `This wallet needs about ${((rentLamports + feeLamports) / 1e9).toFixed(5)} SOL for the network fee${newAccounts.length ? ' and new token accounts' : ''}`);
  }
  // At 'confirmed', like the balances above: simulated at the connection's own 'finalized', money or an account that
  // arrived in the last seconds is refused although the network would take the payment.
  const sim = await read(() => connection.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { commitment: 'confirmed', sigVerify: false, replaceRecentBlockhash: true }));
  if (sim.value.err) throw new SolanaSplitError('simulation', 'Solana would refuse this payment, so it was not sent');
  return { transaction: btoa(String.fromCharCode(...raw)), newAccounts, rentLamports, feeLamports, lastValidBlockHeight };
}

export interface SolanaSplitCandidate { reference: string; legs: readonly SolanaSplitLeg[] }

/** Money that reached the first recipient (the shop) in a transaction that does not count as the payment. */
export interface SolanaMisfit { reference: string; from: string | null; mint: string; decimals: number; amount: bigint; blockTime: number | null }

export type VerifySolanaSplitResult =
  | { verified: true; reference: string; from: string; slot: number; blockTime: number | null }
  | { verified: false; reason: string; txState?: UnverifiedTxState; moved?: SolanaMisfit;
      /** Who signed it, for a transaction that went through. */
      signers?: string[] };

/** Pure: does this transaction pay one of the candidates, all legs, exact amounts? */
export function readSolanaSplit(tx: VersionedTransactionResponse, p: { mint: string; decimals: number; payer?: string; /** The agreements this payment may have been made with; the reference says which. */ candidates: readonly SolanaSplitCandidate[] }): VerifySolanaSplitResult {
  if (!tx.meta || tx.meta.err) return { verified: false, reason: 'The transaction failed on chain', txState: 'reverted' };
  const msg = tx.transaction.message;
  const all = msg.getAccountKeys(tx.meta.loadedAddresses ? { accountKeysFromLookups: tx.meta.loadedAddresses } : undefined);
  const keyAt = (i: number) => all.get(i)?.toBase58() ?? '';
  const outer = msg.compiledInstructions.map((i) => ({ program: i.programIdIndex, accounts: [...i.accountKeyIndexes], data: new Uint8Array(i.data) }));
  const inner = (tx.meta.innerInstructions ?? []).flatMap((g) => g.instructions.map((i) => ({ program: i.programIdIndex, accounts: i.accounts, data: decodeBase58(i.data) })));

  const signers = msg.staticAccountKeys.slice(0, msg.header.numRequiredSignatures).map((k) => k.toBase58());
  /** The payer is whoever owns the account the money left, not a delegate that was allowed to move it. */
  const ownerOf = (account: string, authority: string) => (tx.meta?.preTokenBalances ?? []).find((b) => keyAt(b.accountIndex) === account)?.owner ?? authority;

  for (const c of p.candidates) {
    const legs = mergeSolanaLegs(c.legs);
    // A refusal still says what the shop received, so the money can be found and sent back.
    const no = (reason: string): VerifySolanaSplitResult => {
      const moved = legs[0] ? receivedBy(tx, legs[0].owner, p.mint, c.reference) : undefined;
      return { verified: false, reason, signers, ...(moved ? { moved } : {}) };
    };
    const want = new Map(legs.map((l) => [getAssociatedTokenAddressSync(new PublicKey(p.mint), new PublicKey(l.owner), true, TOKEN_PROGRAM_ID).toBase58(), l]));
    const got = new Map<string, bigint>();
    const senders = new Set<string>();
    let marked = false;
    let foreign = false;
    for (const ix of [...outer, ...inner]) {
      if (keyAt(ix.program) !== TOKEN_PROGRAM_ID.toBase58()) continue;
      const acc = ix.accounts.map(keyAt);
      if (!acc.slice(4).includes(c.reference)) {
        // a token transfer that is not part of this payment (another checkout's, or unmarked)
        if (ix.data[0] === TRANSFER || ix.data[0] === TRANSFER_CHECKED) foreign = true;
        continue;
      }
      marked = true;
      // Exactly one reference per transfer: the token program ignores extra keys, so a transfer that named several
      // checkouts would otherwise pay all of them with the same money.
      if (acc.length !== 5) return no('That payment names more than one checkout');
      if (ix.data.length < 10 || ix.data[0] !== TRANSFER_CHECKED || acc[1] !== p.mint || ix.data[9] !== p.decimals) return no('That transaction moves another token');
      got.set(acc[2]!, (got.get(acc[2]!) ?? 0n) + new DataView(ix.data.buffer, ix.data.byteOffset).getBigUint64(1, true));
      senders.add(ownerOf(acc[0]!, acc[3]!));
    }
    if (!marked) continue;
    // one transaction pays one checkout: nothing else may move tokens in it
    if (foreign) return no('That transaction also moves tokens outside this payment');
    for (const [account, leg] of want) {
      const have = got.get(account);
      if (have === undefined) return no('A recipient is missing from that payment');
      if (have !== leg.amount) return no('A recipient was paid another amount than the rule says');
      // the token account must still belong to the person when the money landed
      const after = (tx.meta.postTokenBalances ?? []).find((b) => keyAt(b.accountIndex) === account);
      if (!after || after.owner !== leg.owner || after.mint !== p.mint) return no('A token account in that payment does not belong to the recipient');
    }
    if (got.size !== want.size) return no('That payment has a transfer the rule does not know');
    if (senders.size !== 1) return no('That payment came from more than one wallet');
    const from = [...senders][0]!;
    if (p.payer && from !== p.payer) return no('Payer does not match');
    return { verified: true, reference: c.reference, from, slot: tx.slot, blockTime: tx.blockTime ?? null };
  }
  return { verified: false, reason: 'That transaction is not a payment for this checkout', signers };
}

/**
 * What `owner` gained in this transaction, from the balances the chain recorded; the expected token first. The sender is
 * whoever's balance of that token went down (never the fee payer: some wallets let a third party pay the network fee).
 */
function receivedBy(tx: VersionedTransactionResponse, owner: string, mint: string, reference: string): SolanaMisfit | undefined {
  const change = new Map<string, { owner: string; mint: string; decimals: number; delta: bigint }>();
  const add = (rows: NonNullable<typeof tx.meta>['postTokenBalances'], sign: bigint) => {
    for (const b of rows ?? []) {
      if (!b.owner) continue;
      const k = `${b.owner}:${b.mint}`;
      const was = change.get(k)?.delta ?? 0n;
      change.set(k, { owner: b.owner, mint: b.mint, decimals: b.uiTokenAmount.decimals, delta: was + sign * BigInt(b.uiTokenAmount.amount ?? 0) });
    }
  };
  add(tx.meta?.postTokenBalances, 1n);
  add(tx.meta?.preTokenBalances, -1n);
  const rows = [...change.values()];
  const gained = rows.filter((r) => r.owner === owner && r.delta > 0n).sort((x) => (x.mint === mint ? -1 : 1))[0];
  if (!gained) return undefined;
  const payers = rows.filter((r) => r.mint === gained.mint && r.delta < 0n);
  return { reference, from: payers.length === 1 ? payers[0]!.owner : null, mint: gained.mint, decimals: gained.decimals, amount: gained.delta, blockTime: tx.blockTime ?? null };
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function decodeBase58(s: string): Uint8Array {
  let n = 0n;
  for (const ch of s) { const v = B58.indexOf(ch); if (v < 0) return new Uint8Array(); n = n * 58n + BigInt(v); }
  const body: number[] = [];
  for (; n > 0n; n >>= 8n) body.unshift(Number(n & 255n));
  let zeros = 0;
  while (s[zeros] === '1') zeros++;
  return new Uint8Array([...new Array<number>(zeros).fill(0), ...body]);
}
