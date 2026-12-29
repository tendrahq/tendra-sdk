// What the published tarball carries: no retired chain, no old product name in text, the Tendra names, a working bin.
import { spawn } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import * as root from '../dist/index.js'

const dist = new URL('../dist/', import.meta.url)

/** Sends JSON-RPC lines to the MCP server started by `args` and returns the replies by id. */
function mcp(args: string[], lines: object[], env: Record<string, string> = {}): Promise<Map<unknown, any>> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, args, { env: { ...process.env, GULLYPAY_AGENT_KEY: 'agk_test', ...env }, stdio: ['pipe', 'pipe', 'inherit'] })
    const out = new Map<unknown, any>()
    let buf = ''
    const timer = setTimeout(() => { p.kill(); reject(new Error(`no reply: ${buf}`)) }, 10_000)
    p.stdout.on('data', (d) => {
      buf += String(d)
      for (const l of buf.split('\n').filter(Boolean)) { try { const m = JSON.parse(l); out.set(m.id, m) } catch { /* partial */ } }
      if (out.size >= lines.length) { clearTimeout(timer); p.kill(); resolve(out) }
    })
    for (const l of lines) p.stdin.write(JSON.stringify(l) + '\n')
  })
}

describe('published build', () => {
  it('no dist file names the retired chain 485590 or the old product name', () => {
    for (const f of readdirSync(dist)) {
      const t = readFileSync(new URL(f, dist), 'utf8')
      expect(t, f).not.toMatch(/485590|gully[- ]?chain|gullychain|gullyscan|Gully\s+Pay\b/i)
    }
  })

  it('the Tendra names are the same objects as the GullyPay names kept for 0.1 code', () => {
    expect(root.TendraClient).toBe(root.GullyPayClient)
    expect(root.TendraAgent).toBe(root.GullyPayAgent)
    expect(root.createTendra).toBe(root.createGullyPay)
    expect(root.tendra).toBe(root.gullyPay)
    expect(() => root.tendra.agent('nope')).toThrow(/agk_/)
  })

  it('the agent client defaults to https://tendrahq.xyz/api', async () => {
    const seen: string[] = []
    const agent = new root.TendraAgent('agk_x', { fetch: (async (u: string) => { seen.push(String(u)); return new Response('{"status":"active"}') }) as typeof fetch })
    await agent.me()
    expect(seen).toEqual(['https://tendrahq.xyz/api/agents/v1/me'])
  })

  // FIX-ROUND 2026-12-20: `new TendraClient()` threw "Cannot read properties of undefined (reading 'replace')".
  it('new TendraClient() with no options uses https://tendrahq.xyz/api', async () => {
    const seen: string[] = []
    const real = globalThis.fetch
    globalThis.fetch = (async (u: string) => { seen.push(String(u)); return new Response('{"facilitator":"tendra"}') }) as typeof fetch
    try {
      const c = new root.TendraClient()
      await c.status()
      new root.TendraClient({ facilitatorUrl: '  ' })
    } finally { globalThis.fetch = real }
    expect(seen).toEqual(['https://tendrahq.xyz/api/x402/status'])
    expect(root.DEFAULT_FACILITATOR_URL).toBe('https://tendrahq.xyz/api')
  })

  it('the MCP bin starts whatever path it is run from (npm bin symlinks) and lists its tools', async () => {
    const file = fileURLToPath(new URL('mcp-server.js', dist))
    // Run through an import from -e: argv[1] is not ".../mcp-server.js", as with a symlinked bin.
    const replies = await mcp(['--input-type=module', '-e', `await import(${JSON.stringify(new URL('mcp-server.js', dist).href)})`], [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ])
    expect(replies.get(1).result.serverInfo.name).toBe('gullypay-agent')
    expect(replies.get(2).result.tools.map((t: { name: string }) => t.name)).toEqual(['x402_pay', 'gullypay_checkout', 'gullypay_agent_status'])
    expect(JSON.stringify(replies.get(2).result.tools)).toMatch(/Tendra/)
    expect(readFileSync(file, 'utf8').startsWith('#!/usr/bin/env node')).toBe(true)
  })

  it('--help and --version answer without starting the server: links, version, no banner on a pipe, no old name', async () => {
    const { spawnSync } = await import('node:child_process')
    const file = fileURLToPath(new URL('mcp-server.js', dist))
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    const run = (args: string[]) => spawnSync(process.execPath, [file, ...args], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' }, input: '' })
    const help = run(['--help'])
    expect(help.status).toBe(0)
    expect(help.stdout).not.toContain('\u001b')
    expect(help.stdout).not.toMatch(/Gully\s+(Pay|ID|RPC|AI|Chain)\b|@gullylabs\//)
    for (const s of ['https://tendrahq.xyz', 'https://docs.tendrahq.xyz', 'https://status.gullylabs.xyz', 'team@gullylabs.xyz', 'npm install -g @tendra/pay@latest']) expect(help.stdout).toContain(s)
    expect(help.stdout.split('\n')[0]).toMatchInlineSnapshot(`"tendra-agent-mcp ${pkg.version}: the Tendra MCP server (stdio). AI agents pay HTTP 402s and checkouts from a"`)
    expect(run(['--version']).stdout).toBe(`tendra-agent-mcp ${pkg.version} · https://docs.tendrahq.xyz\n`)
  })

  it('the banner: six ASCII lines, only on a colour terminal; the old bin name gets a moved notice', async () => {
    const m = await import('../lib/x402-sdk/src/mcp-server.js')
    expect(m.MARK).toHaveLength(6)
    for (const row of m.MARK) expect(row).toMatch(/^[\x20-\x7e]{1,12}$/)
    expect(m.banner(true).trimEnd().split('\n')).toHaveLength(6)
    expect(m.banner(false)).toBe('')
    expect(m.bannerOn({ isTTY: true }, { NO_COLOR: '1' })).toBe(false)
    expect(m.bannerOn({ isTTY: true }, { CI: 'true' })).toBe(false)
    expect(m.bannerOn({ isTTY: false }, {})).toBe(false)
    expect(m.bannerOn({ isTTY: true }, {})).toBe(true)
    expect(m.movedNotice('/usr/bin/gullypay-agent-mcp')).toMatch(/tendra-agent-mcp in @tendra\/pay/)
    expect(m.movedNotice('/usr/bin/tendra-agent-mcp')).toBe('')
  })
})
