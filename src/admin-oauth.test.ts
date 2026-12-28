import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACCESS_PREFIX, seal } from "./oauth";
import { ADMIN_INSTRUCTIONS, buildServer, toolNames } from "./server";

/**
 * POST /mcp/admin: the admin_* tools behind free-admin's OAuth. free-admin is a
 * real local server here, so what reaches it is what would reach production.
 */
const SECRET = "test-secret-admin-oauth";
const PUBLIC = "https://mcp.appfreeticket.com";
const VALID = "ft_mcp_valid";
const METADATA = "/.well-known/oauth-protected-resource/mcp/admin";
const CHALLENGE = `Bearer resource_metadata="${PUBLIC}${METADATA}"`;
/** With a Bearer that was refused (RFC 6750). */
const REJECTED = `Bearer error="invalid_token", resource_metadata="${PUBLIC}${METADATA}"`;

type Seen = {
	url: string;
	body: string;
	authorization?: string;
	cookie?: string;
};
let api: Server;
let mcp: Server;
let base: string;
let seen: Seen[];
/** What free-admin's /me answers to VALID. */
let me: { status: number; body: string };

const listen = async (s: Server) => {
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};
const close = (s: Server) =>
	new Promise<void>((r) => {
		s.closeAllConnections();
		s.close(() => r());
	});

async function startMcp(env: Record<string, string>) {
	vi.resetModules();
	vi.stubEnv("MCP_TOKEN_SECRET", SECRET);
	vi.stubEnv("MCP_PUBLIC_URL", `${PUBLIC}/mcp`);
	for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
	const { handleHttp } = await import("./handler");
	mcp = createServer(handleHttp);
	base = await listen(mcp);
}

beforeEach(async () => {
	seen = [];
	me = {
		status: 200,
		body: JSON.stringify({ data: { userId: "u1", role: "SUPER_ADMIN" } }),
	};
	api = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		const { authorization, cookie } = req.headers;
		seen.push({ url: req.url ?? "", body, authorization, cookie });
		const ok = authorization === `Bearer ${VALID}`;
		res.writeHead(ok ? me.status : 401, {
			"content-type": "application/json",
			...(me.status === 307 ? { location: "/login" } : {}),
		});
		res.end(ok ? me.body : "{}");
	});
	await startMcp({ FT_API_URL: await listen(api) });
});
afterEach(async () => {
	await close(mcp);
	await close(api);
	vi.unstubAllEnvs();
});

const rpc = (
	method: string,
	token?: string,
	path = "/mcp/admin",
	params: object = {},
	headers: Record<string, string> = {},
) =>
	fetch(`${base}${path}`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			...(token ? { authorization: `Bearer ${token}` } : {}),
			...headers,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
const INIT = {
	protocolVersion: "2025-06-18",
	capabilities: {},
	clientInfo: { name: "claude-ai", version: "1" },
};
const names = async (r: Response) =>
	(
		(await r.json()) as { result: { tools: { name: string }[] } }
	).result.tools.map((t) => t.name);

describe("/mcp/admin discovery", () => {
	it("publishes its own metadata, with free-admin as authorization server", async () => {
		const r = await fetch(`${base}${METADATA}`);
		expect(r.status).toBe(200);
		expect(await r.json()).toEqual({
			resource: `${PUBLIC}/mcp/admin`,
			authorization_servers: [
				`http://127.0.0.1:${(api.address() as AddressInfo).port}`,
			],
			bearer_methods_supported: ["header"],
			scopes_supported: ["admin"],
		});
	});

	it("defaults to the production origins, whatever FT_OAUTH_ISSUER says", async () => {
		await close(mcp);
		vi.unstubAllEnvs();
		await startMcp({
			FT_API_URL: "https://admin.appfreeticket.com/api/v1",
			FT_OAUTH_ISSUER: "https://other.example",
		});
		const r = await fetch(`${base}${METADATA}`);
		expect(await r.json()).toMatchObject({
			resource: "https://mcp.appfreeticket.com/mcp/admin",
			authorization_servers: ["https://admin.appfreeticket.com"],
		});
	});

	it("leaves the metadata of /mcp as it was", async () => {
		for (const p of ["", "/mcp"]) {
			const r = await fetch(`${base}/.well-known/oauth-protected-resource${p}`);
			expect(await r.json()).toMatchObject({
				resource: `${PUBLIC}/mcp`,
				authorization_servers: [PUBLIC],
				scopes_supported: ["b2b", "read"],
			});
		}
	});
});

describe("/mcp/admin credentials", () => {
	it.each(["initialize", "tools/list", "tools/call"])(
		"%s without a token is a 401 with the challenge",
		async (method) => {
			const r = await rpc(method, undefined, "/mcp/admin", INIT);
			expect(r.status).toBe(401);
			expect(r.headers.get("www-authenticate")).toBe(CHALLENGE);
			expect(await r.text()).not.toContain("admin_");
			expect(seen).toEqual([]);
		},
	);

	it.each([
		["a PAT", () => "ft_admin_pasted"],
		["an API key", () => "ft_live_key"],
		["a refresh token of free-admin", () => "ft_mcr_x"],
		["an authorization code of free-admin", () => "ft_mcc_x"],
		[
			"a token of /mcp",
			() =>
				seal(
					{ k: "ft_live_ok", exp: Date.now() / 1000 + 600 },
					SECRET,
					ACCESS_PREFIX,
				),
		],
	])("%s is a 401 and never reaches free-admin", async (_, token) => {
		const r = await rpc("tools/list", token());
		expect(r.status).toBe(401);
		expect(r.headers.get("www-authenticate")).toBe(REJECTED);
		expect(seen).toEqual([]);
	});

	it("a token free-admin rejects is a 401 with the challenge", async () => {
		const r = await rpc("initialize", "ft_mcp_revoked", "/mcp/admin", INIT);
		expect(r.status).toBe(401);
		expect(r.headers.get("www-authenticate")).toBe(REJECTED);
		expect(await r.text()).not.toContain("ft_mcp_revoked");
		expect(seen.map((s) => s.url)).toEqual(["/api/admin/me"]);
	});

	it.each([
		["500", 500, "{}"],
		["503", 503, "{}"],
		["429", 429, "{}"],
		["a firewall 403", 403, "<html>"],
		["a redirect to the login page", 307, ""],
		["a 200 that is not an identity", 200, "<html>"],
	])(
		"%s from /me is a 503, never a 401 nor a list",
		async (_, status, body) => {
			me = { status, body };
			const r = await rpc("tools/list", VALID);
			expect(r.status).toBe(503);
			expect(r.headers.get("www-authenticate")).toBeNull();
			expect(await r.json()).toEqual({ error: "temporarily_unavailable" });
		},
	);

	it("free-admin unreachable is a 503", async () => {
		await close(api);
		expect((await rpc("tools/list", VALID)).status).toBe(503);
		await new Promise<void>((r) => api.listen(0, r));
	});

	it("an admin token opens nothing on /mcp or /mcp/public", async () => {
		expect((await rpc("tools/list", VALID, "/mcp")).status).toBe(401);
		const pub = await names(await rpc("tools/list", VALID, "/mcp/public"));
		expect(pub.every((n) => n.startsWith("public_"))).toBe(true);
		expect(seen).toEqual([]);
	});

	it("ignores FT_ADMIN_TOKEN and FT_ADMIN_SESSION of the deployment", async () => {
		await close(mcp);
		await startMcp({ FT_ADMIN_TOKEN: VALID, FT_ADMIN_SESSION: "hosted" });
		expect((await rpc("tools/list")).status).toBe(401);
		await rpc("tools/list", VALID);
		expect(seen.every((s) => s.cookie === undefined)).toBe(true);
	});

	it("rate limits requests without a token like anonymous /mcp", async () => {
		await close(mcp);
		await startMcp({ MCP_ANON_RPM: "1" });
		expect((await rpc("tools/list")).status).toBe(401);
		const r = await rpc("tools/list");
		expect(r.status).toBe(429);
		expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
		// A signed-in admin does not share that bucket.
		expect((await rpc("tools/list", VALID)).status).toBe(200);
	});

	it("GET is a 405 and the CORS preflight passes, as on /mcp", async () => {
		expect((await fetch(`${base}/mcp/admin`)).status).toBe(405);
		const r = await fetch(`${base}/mcp/admin`, { method: "OPTIONS" });
		expect(r.status).toBe(204);
		expect(r.headers.get("access-control-allow-headers")).toContain(
			"authorization",
		);
	});
});

describe("/mcp/admin signed in", () => {
	it("lists every admin_* tool but impersonation and nothing else, buyer session or not", async () => {
		const list = await names(
			await rpc(
				"tools/list",
				VALID,
				"/mcp/admin",
				{},
				{
					"x-customer-session": "sess",
				},
			),
		);
		const stdio = [
			...toolNames(buildServer({ apiUrl: "http://x", adminToken: "t" })),
		].filter((n) => n.startsWith("admin_"));
		expect(stdio.length).toBeGreaterThan(40);
		const stdioOnly = ["admin_impersonate", "admin_impersonate_stop"];
		for (const n of stdioOnly) expect(stdio).toContain(n);
		expect(list.sort()).toEqual(
			stdio.filter((n) => !stdioOnly.includes(n)).sort(),
		);
	});

	it("keeps the annotations of the tools", async () => {
		const r = await rpc("tools/list", VALID);
		const { tools } = (
			(await r.json()) as {
				result: { tools: { name: string; annotations: object }[] };
			}
		).result;
		expect(
			tools.find((t) => t.name === "admin_workspaces_delete")?.annotations,
		).toMatchObject({ readOnlyHint: false, destructiveHint: true });
	});

	it("sends its own instructions, which only name its tools", async () => {
		const r = await rpc("initialize", VALID, "/mcp/admin", INIT);
		expect(r.status).toBe(200);
		const { result } = (await r.json()) as {
			result: { instructions: string };
		};
		expect(result.instructions).toBe(ADMIN_INSTRUCTIONS);
		const list = await names(await rpc("tools/list", VALID));
		const named = ADMIN_INSTRUCTIONS.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [];
		expect(named.length).toBeGreaterThan(0);
		for (const n of named) expect(list).toContain(n);
	});

	it("forwards the token as is to /api/admin and keeps it out of the result", async () => {
		const r = await rpc("tools/call", VALID, "/mcp/admin", {
			name: "admin_workspaces",
			arguments: {},
		});
		expect(r.status).toBe(200);
		expect(await r.text()).not.toContain(VALID);
		expect(seen.map((s) => s.url)).toEqual([
			"/api/admin/me",
			"/api/admin/workspaces",
		]);
		expect(seen.every((s) => s.authorization === `Bearer ${VALID}`)).toBe(true);
	});

	it("impersonation cannot be called by name either", async () => {
		const r = await rpc("tools/call", VALID, "/mcp/admin", {
			name: "admin_impersonate",
			arguments: { targetUserId: "u2" },
		});
		expect(await r.text()).toContain("not found");
		expect(seen.map((s) => s.url)).toEqual(["/api/admin/me"]);
	});

	it("admin_users_update cannot change a role; stdio still can", async () => {
		type Tool = { name: string; inputSchema: { properties: object } };
		const { tools } = (
			(await (await rpc("tools/list", VALID)).json()) as {
				result: { tools: Tool[] };
			}
		).result;
		const tool = tools.find((t) => t.name === "admin_users_update");
		expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual([
			"banned",
			"id",
		]);
		const update = (args: object) =>
			rpc("tools/call", VALID, "/mcp/admin", {
				name: "admin_users_update",
				arguments: { id: "u2", role: "SUPER_ADMIN", ...args },
			});
		// Only a role: refused here, nothing is written.
		seen = [];
		expect(await (await update({})).text()).toContain('"isError":true');
		expect(seen.map((s) => s.url)).toEqual(["/api/admin/me"]);
		// Along with a ban: the role is dropped.
		seen = [];
		await update({ banned: true });
		expect(seen[1]).toMatchObject({ url: "/api/admin/users/u2" });
		expect(JSON.parse(seen[1].body)).toEqual({ banned: true });

		const stdio = buildServer({ apiUrl: "http://x", adminToken: "t" });
		const { inputSchema } = (
			stdio as unknown as {
				_registeredTools: Record<
					string,
					{ inputSchema: { shape: Record<string, unknown> } }
				>;
			}
		)._registeredTools.admin_users_update;
		expect(Object.keys(inputSchema.shape)).toContain("role");
	});

	it("a body that is not JSON is a 400 parse error", async () => {
		const r = await fetch(`${base}/mcp/admin`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${VALID}`,
			},
			body: "{not json",
		});
		expect(r.status).toBe(400);
	});
});
