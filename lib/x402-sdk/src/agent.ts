import type { PaymentRequired } from './types.js';

/**
 * Tendra Agent Wallets: pay x402 APIs and Tendra checkouts from an AI agent, inside the spending policy its
 * owner set (budget, daily cap, per-payment cap, allowed merchants/resources/tokens, expiry). Zero dependencies.
 *
 *   import { tendra } from '@tendra/pay';
 *   const agent = tendra.agent(process.env.TENDRA_AGENT_KEY!);
 *   const res = await agent.fetch('https://api.example.com/premium'); // any x402 endpoint: 402 handled for you
 *
 * Custody: by default Tendra holds the agent's session key (encrypted) and signs for it. Pass `signer` when your
 * agent holds its own session key: the SDK then signs each EIP-712 Payment locally (e.g. viem
 * `privateKeyToAccount(key)`), and Tendra only co-signs what passes the policy.
 */

export interface AgentSigner {
  address: string;
  signTypedData(typedData: AgentTypedData): Promise<string>;
}

export interface AgentTypedData {
  domain: { name: string; version: string; chainId: number; verifyingContract: string };
  types: Record<string, { name: string; type: string }[]>;
  primaryType: 'Payment';
  message: { token: string; to: string; amount: bigint; ref: string; nonce: bigint; deadline: bigint };
}

export interface AgentOptions {
  /** Tendra API base URL. Default https://tendrahq.xyz/api */
  baseUrl?: string;
  /** Agent-held session key. Omit when Tendra holds it (signerMode 'server'). */
  signer?: AgentSigner;
  /** Refuse any single payment above this many base units (client-side guard on top of the policy). */
  maxAmount?: bigint;
  fetch?: typeof fetch;
}

export interface AgentPaymentResult {
  paymentId: string;
  status: 'settled' | 'submitted' | 'pending' | 'failed';
  txHash?: string;
  receiptToken?: string;
  expiresAt?: string;
  amount?: string;
  token?: string;
  error?: string;
  replay?: boolean;
}

export interface AgentStatus {
  id: string;
  name: string;
  status: string;
  network: string;
  chainId: number;
  address: string;
  signerMode: 'server' | 'agent';
  signerAddress: string;
  limits: { perPayment: string; perDay: string; budget: string };
  spentTotal: string;
  spentToday: string;
  remainingBudget: string;
  remainingToday: string;
  expiresAt: string;
}

/** A payment the policy (HTTP 402/429) or the chain refused. `code` names the rule, e.g. over_budget. */
export class AgentPaymentError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'AgentPaymentError';
  }
}

// The Tendra API answers on tendrahq.xyz/api and api.tendrahq.xyz (checked live 2026-12-20); the old API host keeps
// answering for older clients.
export const DEFAULT_BASE = 'https://tendrahq.xyz/api';

export class TendraAgent {
  private readonly base: string;
  private readonly http: typeof fetch;

  constructor(private readonly key: string, private readonly opts: AgentOptions = {}) {
    if (!key.startsWith('agk_')) throw new Error('An agent key starts with agk_ (create one on the Agents page)');
    this.base = (opts.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, '');
    this.http = opts.fetch ?? fetch;
  }

  private async api<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const res = await this.http(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.key}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { message: text };
    }
    if (!res.ok) {
      const msg = Array.isArray(data?.message) ? data.message.join('; ') : String(data?.message ?? res.statusText);
      throw new AgentPaymentError(res.status, String(data?.code ?? res.status), msg);
    }
    return data as T;
  }

  /** The agent's policy and what is left to spend. */
  me(): Promise<AgentStatus> {
    return this.api('GET', '/agents/v1/me');
  }

  /** Pays an x402 resource registered on Tendra and returns the receipt. */
  async payX402(resource: string, o: { idempotencyKey?: string } = {}): Promise<AgentPaymentResult> {
    const h = o.idempotencyKey ? { 'idempotency-key': o.idempotencyKey } : undefined;
    if (!this.opts.signer) return this.api('POST', '/agents/v1/x402/pay', { resource }, h);
    return this.signed({ kind: 'x402', resource }, h);
  }

  /** Pays a Tendra checkout (session id or a checkout URL). */
  async payCheckout(sessionOrUrl: string, o: { idempotencyKey?: string } = {}): Promise<AgentPaymentResult> {
    const m = sessionOrUrl.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (!m) throw new Error('Not a checkout session id or URL');
    const h = o.idempotencyKey ? { 'idempotency-key': o.idempotencyKey } : undefined;
    if (!this.opts.signer) return this.api('POST', `/agents/v1/checkout/${m[0]}/pay`, undefined, h);
    return this.signed({ kind: 'checkout', sessionId: m[0] }, h);
  }

  private async signed(body: { kind: 'x402' | 'checkout'; resource?: string; sessionId?: string }, headers?: Record<string, string>): Promise<AgentPaymentResult> {
    const prep = await this.api<{ paymentId: string; status: string; typedData?: any } & AgentPaymentResult>('POST', '/agents/v1/prepare', body, headers);
    if (prep.status !== 'pending' || !prep.typedData) return prep;
    const td = prep.typedData;
    const typed: AgentTypedData = {
      domain: { ...td.domain, chainId: Number(td.domain.chainId) },
      types: td.types,
      primaryType: 'Payment',
      message: { ...td.message, amount: BigInt(td.message.amount), nonce: BigInt(td.message.nonce), deadline: BigInt(td.message.deadline) },
    };
    if (this.opts.maxAmount !== undefined && typed.message.amount > this.opts.maxAmount) {
      throw new AgentPaymentError(402, 'client_max_amount', `Payment of ${typed.message.amount} is above maxAmount ${this.opts.maxAmount}`);
    }
    const signature = await this.opts.signer!.signTypedData(typed);
    return this.api('POST', '/agents/v1/submit', { paymentId: prep.paymentId, signature });
  }

  /**
   * fetch() that pays HTTP 402: on a 402 with x402 requirements it pays through the agent wallet and retries once
   * with `X-Payment-Receipt`. Other responses are returned as they are.
   */
  async fetch(url: string, init?: RequestInit): Promise<Response> {
    const first = await this.http(url, init);
    if (first.status !== 402) return first;
    const req = await parseRequirements(first);
    if (!req) return first;
    const accept = req.accepts?.[0];
    if (this.opts.maxAmount !== undefined && accept && BigInt(accept.amount) > this.opts.maxAmount) {
      throw new AgentPaymentError(402, 'client_max_amount', `Price ${accept.amount} is above maxAmount ${this.opts.maxAmount}`);
    }
    const paid = await this.payX402(req.resource?.url ?? url);
    if (paid.status !== 'settled' || !paid.receiptToken) {
      throw new AgentPaymentError(402, 'not_settled', paid.error ?? `Payment ${paid.paymentId} is ${paid.status}`);
    }
    const headers = new Headers(init?.headers);
    headers.set('X-Payment-Receipt', paid.receiptToken);
    return this.http(url, { ...init, headers });
  }
}

async function parseRequirements(res: Response): Promise<PaymentRequired | null> {
  const header = res.headers.get('X-Payment');
  if (header) {
    try {
      return JSON.parse(header) as PaymentRequired;
    } catch {
      // fall through to the body
    }
  }
  try {
    const body = (await res.clone().json()) as PaymentRequired;
    return Array.isArray(body?.accepts) ? body : null;
  } catch {
    return null;
  }
}

export function createTendra(o: { baseUrl?: string } = {}) {
  return {
    agent: (key: string, opts: Omit<AgentOptions, 'baseUrl'> = {}) => new TendraAgent(key, { ...opts, baseUrl: o.baseUrl }),
  };
}

/** Default client for https://tendrahq.xyz/api. */
export const tendra = createTendra();

/** @deprecated Use TendraAgent (Tendra was called Tendra). Kept so existing code keeps compiling. */
export const GullyPayAgent = TendraAgent;
/** @deprecated Use TendraAgent. */
export type GullyPayAgent = TendraAgent;
/** @deprecated Use createTendra. */
export const createGullyPay = createTendra;
/** @deprecated Use tendra. */
export const gullyPay = tendra;
