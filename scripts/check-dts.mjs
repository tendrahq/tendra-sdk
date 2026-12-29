#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/* Consumer type check of the BUILT package (run after `npm run build`): a file that imports every export
   subpath, type-checked the strictest way a consumer can, `skipLibCheck: false`, in ESM (.mts) and CommonJS
   (.cts) under NodeNext resolution. Catches broken .d.ts that the source typecheck cannot see, e.g. a bundler
   turning a type re-export into `declare const x: typeof SomeType` (TS2693) or importing viem's private
   `viem/_types/...` paths (TS2307). The package resolves itself by name (self-reference through "exports"). */
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const skip = (process.env.DTS_SKIP || '').split(',').filter(Boolean)
const subs = Object.entries(pkg.exports || {})
  .filter(([s, v]) => !s.includes('*') && !/\.(json|css|graphql)$/.test(s) && !(typeof v === 'string' && !/\.[cm]?js$/.test(v)))
  .filter(([s, v]) => typeof v === 'string' || v.types || v.import?.types || v.require?.types)
  .map(([s, v]) => ({ spec: s === '.' ? pkg.name : pkg.name + s.slice(1), cjs: typeof v === 'string' || Boolean(v.require || v.default) }))
  .filter((s) => !skip.includes(s.spec))
const dir = join(root, '.dts-check')
rmSync(dir, { recursive: true, force: true })
mkdirSync(dir, { recursive: true })
// An ESM-only subpath (no "require" condition, e.g. the MCP server entry) is checked in the .mts consumer only.
writeFileSync(join(dir, 'consumer.mts'), subs.map((s, i) => `import * as m${i} from '${s.spec}'\nvoid m${i}`).join('\n') + '\n')
writeFileSync(join(dir, 'consumer.cts'), subs.filter((s) => s.cjs).map((s, i) => `import m${i} = require('${s.spec}')\nvoid m${i}`).join('\n') + '\n')
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc')
let failed = false
for (const f of ['consumer.mts', 'consumer.cts']) {
  try {
    execFileSync(process.execPath, [tsc, '--noEmit', '--strict', '--skipLibCheck', 'false', '--target', 'es2022', '--module', 'nodenext',
      '--moduleResolution', 'nodenext', '--jsx', 'react-jsx', '--types', 'node', join(dir, f)], { cwd: root, stdio: 'inherit' })
    console.log(`ok   ${f}: ${f.endsWith('.cts') ? subs.filter((s) => s.cjs).length : subs.length} entry points, skipLibCheck off`)
  } catch { failed = true; console.error(`FAIL ${f}`) }
}
rmSync(dir, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
