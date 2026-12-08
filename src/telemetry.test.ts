import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Creds } from "./api";
import { buildServer } from "./server";
import {
	type Analytics,
	analyticsFromEnv,
	decodeSession,
	distinctIdFor,
	encodeSession,
	errorCode,
	initializeParams,
	newSession,
	type SessionTelemetry,
	toolLayer,
} from "./telemetry";
import { VERSION } from "./version";

/** Every event posthog-node would have sent (module mocked below). */
const sent: { distinctId: string; event: string; properties: object }[] = [];
const constructed: { token: string; host?: string }[] = [];
vi.mock("posthog-node", () => ({
	PostHog: class {
		constructor(token: string, opts: { host?: string }) {
			constructed.push({ token, host: opts.host });
		}
		async captureImmediate(m: {
			distinctId: string;
			event: string;
			properties: object;
		}) {
			sent.push(m);
		}
	},
}));

const SENTINEL = "SENTINEL-arg-9f3a@example.com";

function fakeAnalytics() {
	const events: {
		event: string;
		distinctId: string;
		properties: Record<string, unknown>;
	}[] = [];
	const analytics: Analytics = {
		capture: vi.fn(async (event, distinctId, properties) => {
			events.push({ event, distinctId, properties });
		}),
	};
	return { analytics, events };
}

/** free-admin stub: answers 404 not_found to every call, echoing what it got. */
function stubUpstream() {
	const calls: Request[] = [];
	const real = globalThis.fetch;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const req = input instanceof Request ? input : new Request(input, init);
			if (new URL(req.url).hostname === "127.0.0.1") return real(input, init);
			calls.push(req);
			return new Response(
				JSON.stringify({
					error: { code: "not_found", message: `no event ${req.url}` },
				}),
				{ status: 404, headers: { "content-type": "application/json" } },
			);
		}),
	);
	return calls;
}

async function callTool(creds: Creds, telemetry: SessionTelemetry) {
	const [c, s] = InMemoryTransport.createLinkedPair();
	await buildServer(creds, { telemetry }).connect(s);
	const client = new Client({ name: "test", version: "0.0.0" });
	await client.connect(c);
	const result = await client.callTool({
		name: "public_events_get",
		arguments: { slug: SENTINEL },
	});
	await client.close();
	return result;
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	sent.length = 0;
	constructed.length = 0;
});

describe("toolLayer", () => {
	it.each([
		["public_events_list", "public"],
		["public_orders_create", "public"],
		["customer_tickets_list", "customer"],
		["customer_community_me", "customer"],
		["admin_organizations_list", "admin"],
		["events_list", "b2b"],
		["whoami", "b2b"],
		["reports_financials", "b2b"],
	])("%s → %s", (name, layer) => {
		expect(toolLayer(name)).toBe(layer);
	});
});

describe("analyticsFromEnv", () => {
	it("is a no-op (undefined) without POSTHOG_PROJECT_TOKEN", () => {
		expect(analyticsFromEnv({})).toBeUndefined();
		expect(analyticsFromEnv({ POSTHOG_PROJECT_TOKEN: "  " })).toBeUndefined();
	});

	it("sends through posthog-node, default host us.i.posthog.com", async () => {
		const a = analyticsFromEnv({ POSTHOG_PROJECT_TOKEN: "phc_test" });
		await a?.capture("e", "d", { x: 1 });
		expect(constructed).toEqual([
			{ token: "phc_test", host: "https://us.i.posthog.com" },
		]);
		expect(sent).toEqual([
			{ distinctId: "d", event: "e", properties: { x: 1 } },
		]);
	});

	it("honours POSTHOG_HOST", async () => {
		await analyticsFromEnv({
			POSTHOG_PROJECT_TOKEN: "phc_test",
			POSTHOG_HOST: "https://eu.i.posthog.com",
		})?.capture("e", "d", {});
		expect(constructed[0].host).toBe("https://eu.i.posthog.com");
	});
});

describe("mcp_tool_called", () => {
	it("is captured over HTTP with outcome only — never args or results", async () => {
		const upstream = stubUpstream();
		const { analytics, events } = fakeAnalytics();
		const client = {
			transport: "http" as const,
			name: "claude-ai",
			version: "1.0.0",
		};
		const result = await callTool(
			{ apiUrl: "https://api.test", client },
			{
				analytics,
				client,
				distinctId: "mcp_anon_abc",
				auth: "anonymous",
			},
		);
		expect(result.isError).toBe(true);
		expect(events).toHaveLength(1);
		const [e] = events;
		expect(e.event).toBe("mcp_tool_called");
		expect(e.distinctId).toBe("mcp_anon_abc");
		expect(e.properties).toMatchObject({
			tool: "public_events_get",
			layer: "public",
			mcp_client_name: "claude-ai",
			mcp_client_version: "1.0.0",
			server_version: VERSION,
			transport: "http",
			ok: false,
			error_code: "not_found",
			auth: "anonymous",
			$process_person_profile: false,
		});
		expect(typeof e.properties.duration_ms).toBe("number");
		// The argument reached free-admin (and the error text echoes it)...
		expect(upstream[0].url).toContain(encodeURIComponent(SENTINEL));
		// ...but never the event.
		expect(JSON.stringify(events)).not.toContain("SENTINEL");
		expect(JSON.stringify(events)).not.toContain("example.com");
	});

	it("captures nothing over stdio", async () => {
		stubUpstream();
		const { analytics } = fakeAnalytics();
		const client = { transport: "stdio" as const, name: "claude-code" };
		await callTool(
			{ apiUrl: "https://api.test", client },
			{ analytics, client, distinctId: "x", auth: "anonymous" },
		);
		expect(analytics.capture).not.toHaveBeenCalled();
	});
});

describe("errorCode", () => {
	it("reads error.code from our structured errors", () => {
		expect(
			errorCode({
				isError: true,
				content: [{ type: "text", text: '{"error":{"code":"forbidden"}}' }],
			}),
		).toBe("forbidden");
		expect(
			errorCode({ isError: true, content: [{ type: "text", text: "boom" }] }),
		).toBe("tool_error");
		expect(errorCode({ content: [] })).toBeUndefined();
	});
});

describe("MCP session id", () => {
	it("round-trips the client info and a random id", () => {
		const s = newSession({ name: "ChatGPT", version: "1.2" });
		const decoded = decodeSession(encodeSession(s));
		expect(decoded).toEqual(s);
		expect(encodeSession(s)).toMatch(/^ftms_[A-Za-z0-9_-]+$/);
	});

	it("rejects garbage and re-sanitizes what it decodes", () => {
		expect(decodeSession(undefined)).toBeUndefined();
		expect(decodeSession("ftms_%%%")).toBeUndefined();
		expect(decodeSession("abc")).toBeUndefined();
		const forged = `ftms_${Buffer.from(
			JSON.stringify({ i: "abcdefgh12", n: "é".repeat(5) + "y".repeat(100) }),
		).toString("base64url")}`;
		expect(decodeSession(forged)?.name).toBe("y".repeat(64));
	});

	it("finds the initialize params in a single or batched body", () => {
		const init = {
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2025-06-18", clientInfo: { name: "x" } },
		};
		expect(initializeParams(init)?.protocolVersion).toBe("2025-06-18");
		expect(initializeParams([init])?.clientInfo).toEqual({ name: "x" });
		expect(initializeParams({ method: "tools/call" })).toBeUndefined();
	});

	it("distinct id: hashed key when authenticated, session id otherwise", () => {
		const id = distinctIdFor("ft_live_secret", "sess");
		expect(id).toMatch(/^mcp_key_[0-9a-f]{24}$/);
		expect(id).not.toContain("secret");
		expect(distinctIdFor("ft_live_secret", "other")).toBe(id);
		expect(distinctIdFor(undefined, "sess")).toBe("mcp_anon_sess");
	});
});

describe("hosted HTTP handler (end to end)", () => {
	let server: Server | undefined;
	afterEach(() => {
		server?.close();
		server = undefined;
	});

	async function boot(token?: string) {
		vi.resetModules();
		if (token) vi.stubEnv("POSTHOG_PROJECT_TOKEN", token);
		else vi.stubEnv("POSTHOG_PROJECT_TOKEN", "");
		vi.stubEnv("FT_API_URL", "https://api.test");
		const { handleHttp } = await import("./handler");
		server = createServer(handleHttp);
		await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
		const { port } = server.address() as AddressInfo;
		return `http://127.0.0.1:${port}/mcp/public`;
	}

	const headers = {
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
	};

	async function session(url: string) {
		const init = await fetch(url, {
			method: "POST",
			headers,
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: {
					protocolVersion: "2025-06-18",
					capabilities: {},
					clientInfo: { name: "claude-ai", version: "0.1.0" },
				},
			}),
		});
		expect(init.status).toBe(200);
		const sessionId = init.headers.get("mcp-session-id") ?? "";
		const call = await fetch(url, {
			method: "POST",
			headers: {
				...headers,
				"mcp-session-id": sessionId,
				"mcp-protocol-version": "2025-06-18",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: { name: "public_events_get", arguments: { slug: SENTINEL } },
			}),
		});
		expect(call.status).toBe(200);
		return sessionId;
	}

	it("threads clientInfo from initialize to the X-FT-* headers and PostHog", async () => {
		const upstream = stubUpstream();
		const url = await boot("phc_test");
		const sessionId = await session(url);
		expect(sessionId).toMatch(/^ftms_/);

		expect(upstream).toHaveLength(1);
		const h = upstream[0].headers;
		expect(h.get("x-ft-client")).toBe("mcp");
		expect(h.get("x-ft-client-name")).toBe("claude-ai");
		expect(h.get("x-ft-client-version")).toBe("0.1.0");
		expect(h.get("x-ft-server-version")).toBe(VERSION);
		expect(h.get("x-ft-transport")).toBe("http");

		expect(sent.map((e) => e.event)).toEqual([
			"mcp_session_initialized",
			"mcp_tool_called",
		]);
		const [init, call] = sent;
		expect(init.properties).toMatchObject({
			mcp_client_name: "claude-ai",
			mcp_client_version: "0.1.0",
			protocol_version: "2025-06-18",
			layer: "public",
			auth: "anonymous",
			endpoint: "/mcp/public",
			server_version: VERSION,
			$process_person_profile: false,
		});
		expect(call.properties).toMatchObject({
			tool: "public_events_get",
			layer: "public",
			mcp_client_name: "claude-ai",
			ok: false,
			error_code: "not_found",
		});
		// Same anonymous id across the session's requests.
		expect(call.distinctId).toBe(init.distinctId);
		expect(init.distinctId).toMatch(/^mcp_anon_/);
		expect(JSON.stringify(sent)).not.toContain("SENTINEL");
	});

	it("captures nothing without POSTHOG_PROJECT_TOKEN (headers still sent)", async () => {
		const upstream = stubUpstream();
		const url = await boot();
		await session(url);
		expect(constructed).toHaveLength(0);
		expect(sent).toHaveLength(0);
		expect(upstream[0].headers.get("x-ft-client-name")).toBe("claude-ai");
	});
});
