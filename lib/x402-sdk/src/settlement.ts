import type { PaymentRequired, PaymentRequirements } from './types.js';

/** Which `accepts` entry to pay: the endpoint's own network (the only preference today). */
export type SettlementPreference = 'endpoint';

export interface ChooseOptions {
  /** Default 'endpoint'. */
  prefer?: SettlementPreference;
  /** Networks the payer can pay on; entries on other networks are skipped. Default: any. */
  canPayOn?: string[];
}

/** The `accepts` entry to pay. Null when none matches `canPayOn`. */
export function chooseRequirement(required: PaymentRequired, opts: ChooseOptions = {}): PaymentRequirements | null {
  const usable = required.accepts.filter((a) => !opts.canPayOn || opts.canPayOn.includes(a.network));
  return usable[0] ?? null;
}
