#!/usr/bin/env node
/**
 * Tendra MCP server (stdio, JSON-RPC 2.0, no dependencies): lets Claude and other MCP agents pay through a Tendra
 * agent wallet, inside its owner's policy.
 *
 *   TENDRA_AGENT_KEY=agk_... [TENDRA_API_URL=https://tendrahq.xyz/api] (GULLYPAY_* still read) [TENDRA_MAX_AMOUNT=1000000] gullypay-agent-mcp
 *
 * Tools: x402_pay (fetch a URL, paying its HTTP 402), gullypay_checkout (pay a checkout session), gullypay_agent_status.
 * Server-held session keys only (an agent that holds its own key uses the SDK with `signer`).
 */
import { TendraAgent, AgentPaymentError } from './agent.js';

export const TOOLS = [
  {
    name: 'x402_pay',
    description:
      'Fetch a URL. If it answers HTTP 402 Payment Required (x402), pay it from the Tendra agent wallet (within the owner\'s budget and caps) and return the paid response.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The http(s) URL to fetch' },
        method: { type: 'string', enum: ['GET', 'POST'], default: 'GET' },
        body: { type: 'string', description: 'Request body for POST (sent as is)' },
      },
      required: ['url'],
    },
  },
  {
    name: 'gullypay_checkout',
    description: 'Pay a Tendra checkout session (id or checkout URL) from the agent wallet.',
    inputSchema: {
      type: 'object',
      properties: { session: { type: 'string', description: 'Checkout session id or URL' } },
      required: ['session'],
    },
  },
  {
    name: 'gullypay_agent_status',
    description: 'Show the agent wallet: status, limits, spent today, remaining budget.',
    inputSchema: { type: 'object', properties: {} },
  },
] as const;

type Json = Record<string, unknown>;

export async function callTool(agent: TendraAgent, name: string, args: Json): Promise<{ content: { type: 'text'; text: string }[]; isError?: boolean }> {
  const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], ...(isError ? { isError } : {}) });
  try {
    if (name === 'x402_pay') {
      const url = String(args.url ?? '');
      if (!/^https?:\/\//.test(url)) return text('url must be http(s)', true);
      const method = args.method === 'POST' ? 'POST' : 'GET';
      const res = await agent.fetch(url, { method, ...(method === 'POST' && typeof args.body === 'string' ? { body: args.body } : {}) });
      const body = (await res.text()).slice(0, 20_000);
      return text(`HTTP ${res.status}\n${body}`, !res.ok);
    }
    if (name === 'gullypay_checkout') {
      const r = await agent.payCheckout(String(args.session ?? ''));
      return text(JSON.stringify(r, null, 2), r.status !== 'settled');
    }
    if (name === 'gullypay_agent_status') return text(JSON.stringify(await agent.me(), null, 2));
    return text(`Unknown tool ${name}`, true);
  } catch (e) {
    if (e instanceof AgentPaymentError) return text(`Refused (${e.code}): ${e.message}`, true);
    return text(e instanceof Error ? e.message : String(e), true);
  }
}

export async function handle(agent: TendraAgent, msg: { id?: unknown; method?: string; params?: Json }): Promise<Json | null> {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'initialize':
      return reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'gullypay-agent', version: '0.1.0' } });
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call':
      return reply(await callTool(agent, String(msg.params?.name ?? ''), (msg.params?.arguments as Json) ?? {}));
    case 'ping':
      return reply({});
    default:
      if (msg.id === undefined) return null; // notification
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
  }
}

/** What the bin entry knows about itself: the published version and the npm package it ships in. */
export interface McpCliInfo {
  version?: string;
  pkg?: string;
}

/** Tendra links. */
export const LINKS = {
  site: 'https://tendrahq.xyz',
  docs: 'https://docs.tendrahq.xyz',
  status: 'https://status.gullylabs.xyz',
  support: 'team@gullylabs.xyz',
} as const;

/**
 * The Tendra mark (mark-ivory.svg) rendered to six lines of ASCII by ink
 * coverage: a rendering of the kit file, not a redraw.
 */
export const MARK = ['  ::::::::', '.-: .... :-.', '-.  .==.  .-', '-.   ==   .-', '.-:  ..  :-.', '  ::::::::'] as const;

const CSI = String.fromCharCode(27) + '[';

/** The banner only on a colour terminal: never with NO_COLOR, TERM=dumb, CI or a pipe. */
export function bannerOn(stream: { isTTY?: boolean }, env: Record<string, string | undefined>): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.TERM === 'dumb' || (env.CI ?? '') !== '') return false;
  return stream.isTTY === true;
}

/** Six lines in the kit's ivory and metal, or '' when off. */
export function banner(on: boolean): string {
  if (!on) return '';
  const ivory = `${CSI}38;2;242;237;225m`;
  const metal = `${CSI}38;2;201;170;108m`;
  const reset = `${CSI}0m`;
  const beside = [`${CSI}1mTendra${reset}`, `${metal}agent wallet MCP server${reset}`, '', `${metal}site${reset}  tendrahq.xyz`, `${metal}docs${reset}  docs.tendrahq.xyz`, ''];
  return MARK.map((row, i) => `  ${ivory}${row.padEnd(12)}${reset}${beside[i] ? `  ${beside[i]}` : ''}`).join('\n') + '\n';
}

export function helpText(info: McpCliInfo = {}): string {
  const pkg = info.pkg ?? '@tendra/pay';
  return `tendra-agent-mcp ${info.version ?? ''}: the Tendra MCP server (stdio). AI agents pay HTTP 402s and checkouts from a
Tendra agent wallet, inside its owner's budget and caps.

  TENDRA_AGENT_KEY=agk_... tendra-agent-mcp
  Optional: TENDRA_API_URL (default https://tendrahq.xyz/api), TENDRA_MAX_AMOUNT. GULLYPAY_* names are still read.
  Tools: x402_pay, gullypay_checkout, gullypay_agent_status.

Links
  site     ${LINKS.site}
  docs     ${LINKS.docs}
  status   ${LINKS.status}
  support  ${LINKS.support}
  update   npm install -g ${pkg}@latest`;
}

/** Run as the old bin name: where it moved, on stderr (stdout carries the protocol). */
export function movedNotice(argv1: string): string {
  return /gullypay-agent-mcp(\.js)?$/.test(argv1) ? 'gullypay-agent-mcp is now tendra-agent-mcp in @tendra/pay: npm install -g @tendra/pay@latest' : '';
}

export async function main(info: McpCliInfo = {}) {
  const args: string[] = process.argv.slice(2);
  if (args.includes('--version') || args.includes('-v')) {
    const b = banner(bannerOn(process.stdout, process.env));
    process.stdout.write(`${b ? `${b}\n` : ''}tendra-agent-mcp ${info.version ?? ''} · ${LINKS.docs}\n`);
    return;
  }
  if (args.includes('--help') || args.includes('-h')) {
    const b = banner(bannerOn(process.stdout, process.env));
    process.stdout.write(`${b ? `${b}\n` : ''}${helpText(info)}\n`);
    return;
  }
  const moved = movedNotice(String(process.argv[1] ?? ''));
  if (moved) process.stderr.write(`${moved}\n`);
  const key = process.env.TENDRA_AGENT_KEY ?? process.env.GULLYPAY_AGENT_KEY ?? '';
  const max = process.env.TENDRA_MAX_AMOUNT ?? process.env.GULLYPAY_MAX_AMOUNT;
  const agent = new TendraAgent(key, { baseUrl: process.env.TENDRA_API_URL ?? process.env.GULLYPAY_API_URL, ...(max ? { maxAmount: BigInt(max) } : {}) });
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async (chunk: string) => {
    buf += chunk;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
        continue;
      }
      const out = await handle(agent, msg);
      if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
    }
  });
}

declare const process: any;
