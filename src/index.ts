#!/usr/bin/env node
/**
 * FreeTicket MCP server (stdio).
 *
 * Exposes FreeTicket's B2B domain (/api/v1) and superadmin (/api/admin) as MCP
 * tools over the clients generated from the contract. Same session as the `ft`
 * CLI: if you have run `ft login`, the MCP is already authenticated.
 *
 * Config (env > ~/.freeticket/config.json > default):
 *   FT_API_URL        API base (default https://admin.appfreeticket.com)
 *   FT_API_KEY        B2B credential (or the session saved by `ft login`)
 *   FT_WORKSPACE_ID   pin every call to one workspace (X-Workspace-Id header);
 *                     unset, the reads widen to every workspace the key reaches
 *   FT_ADMIN_TOKEN    platform service token — enables the admin_* tools
 *                     (/api/admin); wins over FT_ADMIN_SESSION
 *   FT_ADMIN_SESSION  SUPER_ADMIN session cookie — same tools, without a token
 *   FT_CUSTOMER_SESSION buyer session (X-Customer-Session) — enables customer_*
 *   FT_READ_ONLY      "1" registers only the read-only tools
 *
 * ~/.freeticket/config.json is the ft CLI's plaintext file (mode 0600); the
 * CLI does not use the OS keychain, so neither can this server.
 *
 * For the remote HTTP server (claude.ai, connectors), see `src/http.ts`.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { credsFromEnv } from "./api";
import type { ClientTag } from "./client-headers";
import { buildServer } from "./server";

// The client's name/version arrive with initialize, after the server is up:
// the X-FT-* headers read them lazily from the SDK on each call.
const client: ClientTag = { transport: "stdio" };
const creds = { ...credsFromEnv(), client };
if (!creds.apiKey && !creds.adminToken && !creds.adminSession) {
	// No credential is not an error: the public B2C tools remain. For the
	// B2B and admin tools, run `ft login` (or export FT_API_KEY).
	process.stderr.write(
		"FreeTicket MCP: no credential — anonymous mode (public B2C tools only). " +
			"Run `ft login` for the B2B tools.\n",
	);
}

const server = buildServer(creds);
client.info = () => server.server.getClientVersion();
const transport = new StdioServerTransport();
await server.connect(transport);
