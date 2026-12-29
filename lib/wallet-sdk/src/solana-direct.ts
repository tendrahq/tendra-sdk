import { ComputeBudgetProgram, Connection, PublicKey, Transaction, VersionedTransaction, type Finality } from '@solana/web3.js';
import { ASSOCIATED_TOKEN_PROGRAM_ID, AccountLayout, AccountState, TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { resolveRpcUrls } from './rpc';
import { SolanaSplitError, readSolanaSplit, type SolanaSplitCandidate, type VerifySolanaSplitResult } from './solana-split';

/**
 * Direct settlement on Solana: the buyer's own transaction pays the merchant's wallet and Tendra's fee vault at once,
 * so nothing ever waits with Tendra. The payment itself is built and read in solana-split.ts (one exact token transfer
 * per recipient). This file adds the nodes, reading a payment back, and finding it on chain by its reference alone.
 *
 * The reference is the Solana Pay one: a 32-byte key no account uses, added read-only to every transfer of the payment.
 * Nodes index transactions by it, so the payment is found from chain even when the buyer's page is gone.
 */
export type SolanaCluster = 'solana' | 'solana-devnet';

/** How long one node may take before the next is asked. */
const NODE_TIMEOUT_MS = 8_000;
/** Nodes answer at most 1000 signatures at a time; 20 pages is 20,000 transactions that name one payment. */
const PAGE = 1000;
const MAX_PAGES = 20;
/** Lighthouse: checks some wallets (Phantom) add to what they sign. It can stop a transaction, never move money. */
const LIGHTHOUSE = 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95';
const SIG = /^[1-9A-HJ-NP-Za-km-z]{64,120}$/;

/**
 * Nodes for a cluster, the caller's own first. Devnet never falls back to a mainnet node, nor the other way round. A node
 * that refuses (429) or hangs is given up at once instead of being retried for 15 seconds: the next one is asked.
 */
export function solanaConnections(cluster: SolanaCluster, rpcUrl?: string | readonly string[], commitment: Finality = 'finalized'): Connection[] {
  const own = (typeof rpcUrl === 'string' ? [rpcUrl] : [...(rpcUrl ?? [])]).filter(Boolean);
  return [...new Set([...own, ...resolveRpcUrls(cluster, '')])].map((u) => new Connection(u, {
    commitment,
    disableRetryOnRateLimit: true,
    fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(NODE_TIMEOUT_MS) }),
  }));
}

/** Run a build on each node in turn. Only "could not read" moves on to the next; a real refusal is the answer. */
export async function onSolanaNodes<T>(connections: readonly Connection[], run: (c: Connection) => Promise<T>): Promise<T> {
  let last: unknown = new SolanaSplitError('unreadable', 'Solana could not be read');
  for (const c of connections) {
    try {
      return await run(c);
    } catch (e) {
      if (!(e instanceof SolanaSplitError) || e.code !== 'unreadable') throw e;
      last = e;
    }
  }
  throw last;
}

/**
 * How many of `connections` have to answer before "nothing there" counts as proven. `own` = the first n are the caller's
 * own nodes: those decide, and a public node that is busy changes nothing. Without own nodes every one has to answer.
 */
const deciding = (connections: readonly Connection[], own = 0): number => (own > 0 ? Math.min(own, connections.length) : connections.length);

export interface VerifySolanaDirectParams {
  /** Nodes of ONE cluster, in the order to ask. */
  connections: readonly Connection[];
  /** The first `own` of them are the caller's own nodes. */
  own?: number;
  /** How many nodes have to say the same before it counts. Default 1 (an own node), and 2 when only public nodes say so. */
  agree?: number;
  txSignature: string;
  payer?: string;
  /** A token of the classic token program. */
  token: { mint: string; decimals: number };
  candidates: readonly SolanaSplitCandidate[];
}

/** Read a payment back from chain once it is final. A node that cannot answer is skipped; "absent" needs every deciding node to say so. */
export async function verifySolanaDirect(p: VerifySolanaDirectParams): Promise<VerifySolanaSplitResult> {
  if (!SIG.test(p.txSignature)) return { verified: false, reason: 'Malformed transaction signature' };
  const own = deciding(p.connections, p.own);
  const need = Math.min(Math.max(1, p.agree ?? 1), p.connections.length);
  /** The same answer from several nodes, by what it says. */
  const said = new Map<string, { result: VerifySolanaSplitResult; own: number; all: number }>();
  const heard = (result: VerifySolanaSplitResult, slot: number, i: number): VerifySolanaSplitResult | null => {
    const moved = !result.verified ? result.moved : undefined;
    const k = [slot, result.verified, result.verified ? result.from : result.reason, moved?.amount, moved?.from, moved?.mint].join('|');
    const e = said.get(k) ?? { result, own: 0, all: 0 };
    e.all++;
    if (i < own) e.own++;
    said.set(k, e);
    return (e.own > 0 && e.all >= need) || e.all >= Math.max(2, need) ? e.result : null;
  };
  let answered = 0;
  let pending = false;
  for (const [i, c] of p.connections.entries()) {
    try {
      const tx = await c.getTransaction(p.txSignature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
      let done: VerifySolanaSplitResult | null = null;
      if (tx) {
        done = heard(readSolanaSplit(tx, { mint: p.token.mint, decimals: p.token.decimals, ...(p.payer ? { payer: p.payer } : {}), candidates: p.candidates }), tx.slot, i);
        pending = true;
      } else {
        const st = (await c.getSignatureStatuses([p.txSignature], { searchTransactionHistory: true })).value[0];
        // A failure counts only once it is final: before that the same transaction can still land on another fork.
        if (st?.err && st.confirmationStatus === 'finalized') done = heard({ verified: false, reason: 'The transaction failed on chain', txState: 'reverted' }, st.slot, i);
        if (i < own) answered++;
        if (st) pending = true;
      }
      if (done) return done;
    } catch {
      /* next node */
    }
  }
  if (said.size) return { verified: false, reason: 'Waiting for a second Solana node to confirm it', txState: 'pending' };
  if (pending) return { verified: false, reason: 'Transaction sent, not final yet', txState: 'pending' };
  if (answered === own && own > 0) return { verified: false, reason: 'Transaction not found', txState: 'absent' };
  return { verified: false, reason: 'Could not read Solana', txState: 'unreadable' };
}

export interface FindSolanaReferenceOptions {
  /** The first `own` connections are the caller's own nodes: they decide whether the list is complete. */
  own?: number;
  pageSize?: number;
  maxPages?: number;
}

/**
 * Successful, final transactions that carry this reference, oldest first, from every node that answers. Anybody can name
 * a reference, so each node is asked page after page until it has nothing older. `complete` is true only when every
 * deciding node was read to its end: an empty, complete list means "no payment seen", anything less means "ask again".
 * Throws when no node could be read, so a caller never takes "could not read" for "not paid".
 */
export async function findSolanaReference(connections: readonly Connection[], reference: string, o: FindSolanaReferenceOptions = {}): Promise<{ signatures: string[]; complete: boolean }> {
  let ref: PublicKey;
  try { ref = new PublicKey(reference); } catch { throw new SolanaSplitError('bad_address', 'The reference is not a Solana address'); }
  const found = new Map<string, number>();
  const read = await Promise.all(connections.map(async (c): Promise<'all' | 'part' | 'none'> => {
    const mine = new Set<string>();
    let before: string | undefined;
    for (let page = 0; page < (o.maxPages ?? MAX_PAGES); page++) {
      let rows;
      try { rows = await c.getSignaturesForAddress(ref, { limit: o.pageSize ?? PAGE, ...(before ? { before } : {}) }, 'finalized'); } catch { return page ? 'part' : 'none'; }
      // Only an empty page is the end: some nodes give fewer rows than they were asked for.
      if (!rows.length) return 'all';
      const known = mine.size;
      for (const r of rows) { mine.add(r.signature); if (!r.err) found.set(r.signature, r.slot); }
      if (mine.size === known) return 'part'; // the same page again: this node cannot be read to its end
      before = rows[rows.length - 1]!.signature;
    }
    return 'part';
  }));
  if (read.every((r) => r === 'none')) throw new SolanaSplitError('unreadable', 'Solana could not be read');
  const own = deciding(connections, o.own);
  return { signatures: [...found].sort((a, b) => a[1] - b[1]).map(([s]) => s), complete: read.slice(0, own).every((r) => r === 'all') };
}

/**
 * The finalized block height every deciding node has reached (the lowest of them). A transaction whose last valid height
 * is below it can never land any more. Null when one of them could not say.
 */
export async function solanaFinalizedHeight(connections: readonly Connection[], own = 0): Promise<number | null> {
  const all = await Promise.all(connections.slice(0, deciding(connections, own)).map((c) => c.getBlockHeight('finalized').catch(() => null)));
  return all.length && all.every((h) => typeof h === 'number') ? Math.min(...(all as number[])) : null;
}

/** The unsigned transaction with which a wallet opens its own account for a token; null when it already has a usable one. */
export async function buildSolanaOpenAccount(p: { connection: Connection; owner: string; mint: string }): Promise<{ transaction: string; rentLamports: number } | null> {
  const owner = new PublicKey(p.owner);
  const mint = new PublicKey(p.mint);
  const account = getAssociatedTokenAddressSync(mint, owner, true, TOKEN_PROGRAM_ID);
  const read = async <T>(f: () => Promise<T>): Promise<T> => { try { return await f(); } catch { throw new SolanaSplitError('unreadable', 'Solana could not be read'); } };
  const info = await read(() => p.connection.getAccountInfo(account, 'confirmed'));
  if (info) {
    const a = info.owner.equals(TOKEN_PROGRAM_ID) ? AccountLayout.decode(info.data) : null;
    if (!a || !a.owner.equals(owner)) throw new SolanaSplitError('account_taken', 'The token account of this wallet belongs to somebody else');
    if (a.state === AccountState.Frozen) throw new SolanaSplitError('account_frozen', 'The token account of this wallet is frozen');
    return null;
  }
  const { blockhash, lastValidBlockHeight } = await read(() => p.connection.getLatestBlockhash('confirmed'));
  const tx = new Transaction({ feePayer: owner, blockhash, lastValidBlockHeight }).add(createAssociatedTokenAccountIdempotentInstruction(owner, account, owner, mint, TOKEN_PROGRAM_ID));
  const rentLamports = await p.connection.getMinimumBalanceForRentExemption(AccountLayout.span).catch(() => 2_039_280);
  return { transaction: btoa(String.fromCharCode(...tx.serialize({ requireAllSignatures: false, verifySignatures: false }))), rentLamports };
}

/**
 * Broadcast a transaction a wallet has already signed, on every node, so one busy node does not lose it. The same bytes
 * can only ever run once, so sending them again is harmless. `mustName`: refuse anything that does not name one of these
 * accounts (a checkout only passes on payments made for it). Returns the signature, and whether any node took it.
 */
export async function sendSolanaSigned(connections: readonly Connection[], transactionBase64: string, mustName?: readonly string[]): Promise<{ signature: string; accepted: boolean; reason?: string }> {
  const { raw, signature } = readSolanaSigned(transactionBase64, mustName);
  const results = await Promise.all(connections.map((c) => c.sendRawTransaction(raw, { preflightCommitment: 'confirmed', maxRetries: 5 }).then(() => null, (e: unknown) => (e instanceof Error ? e.message : String(e)))));
  const accepted = results.some((r) => r === null || /already been processed/i.test(r));
  return { signature, accepted, ...(accepted ? {} : { reason: (results[0] ?? 'No Solana node answered').replace(/\s+/g, ' ').slice(0, 200) }) };
}

/** Read a signed transaction without sending it: its bytes, its signature, and which of `mustName` it was made for. */
export function readSolanaSigned(transactionBase64: string, mustName?: readonly string[]): { raw: Uint8Array; signature: string; named: string | null } {
  let raw: Uint8Array;
  let tx: VersionedTransaction;
  try {
    raw = Uint8Array.from(atob(transactionBase64), (ch) => ch.charCodeAt(0));
    if (raw.length > 1232) throw new Error('too large');
    tx = VersionedTransaction.deserialize(raw);
  } catch { throw new SolanaSplitError('bad_address', 'That is not a signed Solana transaction'); }
  const first = tx.signatures[0];
  if (!first || first.every((b) => b === 0)) throw new SolanaSplitError('bad_address', 'That transaction is not signed');
  const named = mustName ? tx.message.staticAccountKeys.map((k) => k.toBase58()).find((k) => mustName.includes(k)) ?? null : null;
  if (mustName && !named) throw new SolanaSplitError('bad_address', 'That transaction was not made for this checkout');
  return { raw, signature: base58(first), named };
}

/** An unsigned transaction we built, and the last block height it can land at. */
export interface IssuedSolanaTransaction { transaction: string; lastValidBlockHeight: number }

const core = (tx: Transaction) => tx.instructions.filter((i) => !i.programId.equals(ComputeBudgetProgram.programId) && i.programId.toBase58() !== LIGHTHOUSE);

/** A transaction with one signer, whose signature really is that signer's over exactly these bytes. */
function signedByPayer(transactionBase64: string): { tx: Transaction; signature: string } {
  const { raw, signature } = readSolanaSigned(transactionBase64);
  let tx: Transaction | null = null;
  let valid = false;
  try {
    // Ours are all of the first transaction format, with one signer and no lookup tables.
    if (VersionedTransaction.deserialize(raw).version === 'legacy') {
      tx = Transaction.from(raw);
      valid = tx.signatures.length === 1 && tx.verifySignatures();
    }
  } catch { /* not valid */ }
  if (!tx || !valid) throw new SolanaSplitError('bad_signature', 'That signature does not belong to this payment. Nothing was sent.');
  return { tx, signature };
}

/**
 * Is this signed transaction one of those we built? Same payer, same blockhash and the same instructions, byte for byte;
 * on purpose a wallet may only add its own compute budget and Lighthouse checks. So the signature is real, it can not land
 * after `lastValidBlockHeight` (no durable nonce), and it moves what was agreed and nothing else.
 */
export function matchSolanaSigned(transactionBase64: string, issued: readonly IssuedSolanaTransaction[]): { signature: string; index: number; lastValidBlockHeight: number } {
  const { tx, signature } = signedByPayer(transactionBase64);
  const got = core(tx);
  const index = issued.findIndex((i) => {
    const built = Transaction.from(Uint8Array.from(atob(i.transaction), (ch) => ch.charCodeAt(0)));
    const want = core(built);
    return built.recentBlockhash === tx.recentBlockhash && !!built.feePayer && !!tx.feePayer?.equals(built.feePayer) && want.length === got.length
      && want.every((w, n) => {
        const g = got[n]!;
        return w.programId.equals(g.programId) && w.data.length === g.data.length && w.data.every((b, k) => b === g.data[k])
          && w.keys.length === g.keys.length && w.keys.every((k, m) => k.pubkey.equals(g.keys[m]!.pubkey));
      });
  });
  if (index < 0) throw new SolanaSplitError('changed', 'Your wallet changed this payment, so it was not sent. Try again or use another wallet.');
  return { signature, index, lastValidBlockHeight: issued[index]!.lastValidBlockHeight };
}

/** Does this signed transaction only open token accounts (the shop's own, before its first payment)? Throws when it does anything else. */
export function assertSolanaOpenAccount(transactionBase64: string): void {
  const all = core(signedByPayer(transactionBase64).tx);
  if (!all.length || !all.every((i) => i.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID) && i.data.length <= 1 && (i.data[0] ?? 0) <= 1)) {
    throw new SolanaSplitError('changed', 'That transaction is not one of this shop\'s. Nothing was sent.');
  }
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) + BigInt(b);
  let out = '';
  for (; n > 0n; n /= 58n) out = B58[Number(n % 58n)]! + out;
  for (const b of bytes) { if (b !== 0) break; out = `1${out}`; }
  return out;
}
