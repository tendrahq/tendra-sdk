// The `tendra-agent-mcp` / `gullypay-agent-mcp` bin: the stdio MCP server, bundled. Importing this file starts it.
import { main } from '../lib/x402-sdk/src/mcp-server.js'

/** This package's version, printed by --version. test/published.test.ts holds it to package.json. */
export const VERSION = '0.2.4'

void main({ version: VERSION, pkg: '@tendra/pay' })
