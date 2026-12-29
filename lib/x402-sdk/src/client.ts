import type {
  X402ClientConfig,
  X402PayRequest,
  X402PayResponse,
  PaymentRequired,
  X402StatusResponse,
  X402VerifyResponse,
  X402RefundResponse,
} from './types.js';
import { chooseRequirement } from './settlement.js';

/** The Tendra API, used when no facilitatorUrl is given (the old API host keeps answering for older clients). */
export const DEFAULT_FACILITATOR_URL = 'https://tendrahq.xyz/api';

/** An Error carrying the facilitator's own message (e.g. "Payment verification failed: …"). */
export class X402FacilitatorError extends Error {
  constructor(
    readonly operation: string,
    readonly status: number,
    readonly detail: string,
  ) {
    super(`x402 ${operation} failed: ${status}${detail ? ` ${detail}` : ''}`);
    this.name = 'X402FacilitatorError';
  }
}

async function facilitatorError(res: Response, operation: string): Promise<X402FacilitatorError> {
  let detail = '';
  try {
    const text = await res.text();
    try {
      const body = JSON.parse(text) as { message?: unknown };
      detail = Array.isArray(body.message) ? body.message.join('; ') : String(body.message ?? text);
    } catch {
      detail = text;
    }
  } catch {
    // body unreadable: status alone
  }
  return new X402FacilitatorError(operation, res.status, detail.slice(0, 500));
}

export class TendraClient {
  private readonly facilitatorUrl: string;
  private readonly apiKey?: string;
  private readonly preferSettlement: 'endpoint';

  constructor(config: X402ClientConfig = {}) {
    const url = typeof config.facilitatorUrl === 'string' && config.facilitatorUrl.trim() ? config.facilitatorUrl.trim() : DEFAULT_FACILITATOR_URL;
    this.facilitatorUrl = url.replace(/\/+$/, '');
    this.apiKey = config.apiKey;
    this.preferSettlement = config.preferSettlement ?? 'endpoint';
  }

  /**
   * The `accepts` entry to pay, honouring `preferSettlement` and the networks you can pay on.
   */
  chooseRequirement(required: PaymentRequired, canPayOn?: string[]) {
    return chooseRequirement(required, { prefer: this.preferSettlement, canPayOn });
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) h['Authorization'] = `Bearer ${this.apiKey}`;
    return h;
  }

  async status(): Promise<X402StatusResponse> {
    const res = await fetch(`${this.facilitatorUrl}/x402/status`, { headers: this.headers() });
    if (!res.ok) throw await facilitatorError(res, 'status');
    return res.json() as Promise<X402StatusResponse>;
  }

  async pay(request: X402PayRequest): Promise<X402PayResponse> {
    const res = await fetch(`${this.facilitatorUrl}/x402/pay`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(request),
    });
    if (!res.ok) throw await facilitatorError(res, 'pay');
    return res.json() as Promise<X402PayResponse>;
  }

  async verify(receiptToken: string): Promise<X402VerifyResponse> {
    const res = await fetch(`${this.facilitatorUrl}/x402/verify`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ receiptToken }),
    });
    if (!res.ok) throw await facilitatorError(res, 'verify');
    return res.json() as Promise<X402VerifyResponse>;
  }

  async refund(receiptToken: string, reason?: string): Promise<X402RefundResponse> {
    const res = await fetch(`${this.facilitatorUrl}/x402/refund`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ receiptToken, reason }),
    });
    if (!res.ok) throw await facilitatorError(res, 'refund');
    return res.json() as Promise<X402RefundResponse>;
  }

  parsePaymentRequired(response: Response): PaymentRequired | null {
    if (response.status !== 402) return null;
    const header = response.headers.get('X-Payment');
    if (!header) return null;
    try {
      return JSON.parse(header) as PaymentRequired;
    } catch {
      return null;
    }
  }

  async fetchWithPayment(
    url: string,
    payFn: (requirements: PaymentRequired) => Promise<X402PayResponse>,
    init?: RequestInit,
  ): Promise<Response> {
    const firstResponse = await fetch(url, init);

    if (firstResponse.status !== 402) return firstResponse;

    const requirements = this.parsePaymentRequired(firstResponse);
    if (!requirements) throw new Error('402 received but no X-Payment header');

    // The preferred entry first, so `requirements.accepts[0]` is the one to pay.
    const chosen = this.chooseRequirement(requirements);
    const ordered = chosen ? { ...requirements, accepts: [chosen, ...requirements.accepts.filter((a) => a !== chosen)] } : requirements;
    const receipt = await payFn(ordered);

    return fetch(url, {
      ...init,
      headers: {
        ...Object.fromEntries(new Headers(init?.headers).entries()),
        'X-Payment-Receipt': receipt.receiptToken,
      },
    });
  }
}

/** @deprecated Use TendraClient (Tendra was called Tendra). Kept so existing code keeps compiling. */
export const GullyPayClient = TendraClient;
/** @deprecated Use TendraClient. */
export type GullyPayClient = TendraClient;
