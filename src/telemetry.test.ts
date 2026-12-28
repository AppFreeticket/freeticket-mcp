import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Creds } from "./api";
import { ACCESS_PREFIX, seal } from "./oauth";
import { buildServer } from "./server";
import {
	type Analytics,
	analyticsFromEnv,
	CAPTURE_TIMEOUT_MS,
	decodeSession,
	distinctIdFor,
	encodeSession,
	errorCode,
	initializeParams,
	instrumentTools,
	newSession,
	type SessionTelemetry,
	settleCaptures,
	toolLayer,
} from "./telemetry";
import { VERSION } from "./version";

/** The posthog-node double, and every event it would have sent. */
const { sent, constructed, ph, posthogFactory } = vi.hoisted(() => {
	const sent: { distinctId: string; event: string; properties: object }[] = [];
	const constructed: { token: string; opts: Record<string, unknown> }[] = [];
	/** ok, hang (never resolves) or reject. */
	const ph = { mode: "ok" };
	const posthogFactory = () => ({
		PostHog: class {
			constructor(token: string, opts: Record<string, unknown>) {
				constructed.push({ token, opts });
			}
			captureImmediate(m: {
				distinctId: string;
				event: string;
				properties: object;
			}) {
				if (ph.mode === "hang") return new Promise(() => {});
				if (ph.mode === "reject")
					return Promise.reject(new Error("posthog down"));
				sent.push(m);
				return Promise.resolve();
			}
		},
	});
	return { sent, constructed, ph, posthogFactory };
});
vi.mock("posthog-node", () => posthogFactory());

const SENTINEL = "SENTINEL-arg-9f3a@example.com";
const SECRET = "test-secret";

function fakeAnalytics(capture?: Analytics["capture"]) {
	const events: {
		event: string;
		distinctId: string;
		properties: Record<string, unknown>;
	}[] = [];
	const analytics: Analytics = {
		capture: vi.fn(
			capture ??
				(async (event, distinctId, properties) => {
					events.push({ event, distinctId, properties });
				}),
		),
	};
	return { analytics, events };
}

/** free-admin stub: answers 404 not_found to every call, recording what it got. */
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

async function connect(creds: Creds, telemetry: SessionTelemetry) {
	const [c, s] = InMemoryTransport.createLinkedPair();
	await buildServer(creds, { telemetry }).connect(s);
	const client = new Client({ name: "test", version: "0.0.0" });
	await client.connect(c);
	return client;
}

async function callTool(creds: Creds, telemetry: SessionTelemetry) {
	const client = await connect(creds, telemetry);
	const result = await client.callTool({
		name: "public_events_get",
		arguments: { slug: SENTINEL },
	});
	await client.close();
	await settleCaptures();
	return result;
}

/** A stand-in McpServer that hands back the (wrapped) callback it receives. */
function fakeServer() {
	const cbs = new Map<string, (...a: unknown[]) => Promise<unknown>>();
	const server = {
		tool: (...args: unknown[]) => {
			cbs.set(
				args[0] as string,
				args[args.length - 1] as (...a: unknown[]) => Promise<unknown>,
			);
			return {};
		},
	} as unknown as McpServer;
	return { server, cbs };
}

const http = { transport: "http" as const, name: "claude-ai", version: "1.0" };

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.useRealTimers();
	sent.length = 0;
	constructed.length = 0;
	ph.mode = "ok";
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

	it("sends through posthog-node: default host, short timeout, one retry", async () => {
		const a = analyticsFromEnv({ POSTHOG_PROJECT_TOKEN: "phc_test" });
		await a?.capture("e", "d", { x: 1 });
		expect(constructed).toHaveLength(1);
		expect(constructed[0].token).toBe("phc_test");
		expect(constructed[0].opts).toMatchObject({
			host: "https://us.i.posthog.com",
			requestTimeout: 2000,
			fetchRetryCount: 1,
		});
		expect(sent).toEqual([
			{ distinctId: "d", event: "e", properties: { x: 1 } },
		]);
	});

	it("honours POSTHOG_HOST", async () => {
		await analyticsFromEnv({
			POSTHOG_PROJECT_TOKEN: "phc_test",
			POSTHOG_HOST: "https://eu.i.posthog.com",
		})?.capture("e", "d", {});
		expect(constructed[0].opts.host).toBe("https://eu.i.posthog.com");
	});

	it("gives up on a captureImmediate that never resolves", async () => {
		vi.useFakeTimers();
		ph.mode = "hang";
		const done = analyticsFromEnv({ POSTHOG_PROJECT_TOKEN: "t" })?.capture(
			"e",
			"d",
			{},
		);
		await vi.advanceTimersByTimeAsync(CAPTURE_TIMEOUT_MS + 1);
		await expect(done).resolves.toBeUndefined();
	});

	it("swallows a rejecting captureImmediate", async () => {
		ph.mode = "reject";
		await expect(
			analyticsFromEnv({ POSTHOG_PROJECT_TOKEN: "t" })?.capture("e", "d", {}),
		).resolves.toBeUndefined();
	});

	it("swallows a failing import of posthog-node", async () => {
		vi.resetModules();
		vi.doMock("posthog-node", () => {
			throw new Error("cannot load posthog-node");
		});
		try {
			const fresh = await import("./telemetry");
			await expect(
				fresh
					.analyticsFromEnv({ POSTHOG_PROJECT_TOKEN: "t" })
					?.capture("e", "d", {}),
			).resolves.toBeUndefined();
			expect(constructed).toHaveLength(0);
		} finally {
			vi.doMock("posthog-node", () => posthogFactory());
		}
	});
});

describe("mcp_tool_called", () => {
	it("is captured over HTTP with outcome only — never args or results", async () => {
		const upstream = stubUpstream();
		const { analytics, events } = fakeAnalytics();
		const result = await callTool(
			{ apiUrl: "https://api.test", client: http },
			{
				analytics,
				client: http,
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
			mcp_client_version: "1.0",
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

	it("a capture that never resolves or throws does not hold or break the call", async () => {
		vi.useFakeTimers();
		for (const capture of [
			() => new Promise<void>(() => {}),
			() => Promise.reject(new Error("down")),
			() => {
				throw new Error("sync throw");
			},
		] as Analytics["capture"][]) {
			const { server, cbs } = fakeServer();
			const { analytics } = fakeAnalytics(capture);
			instrumentTools(server, {
				analytics,
				client: http,
				distinctId: "d",
				auth: "anonymous",
			}).tool("public_events_list", "d", {}, async () => ({
				content: [{ type: "text", text: "{}" }],
			}));
			await expect(cbs.get("public_events_list")?.({})).resolves.toEqual({
				content: [{ type: "text", text: "{}" }],
			});
			expect(analytics.capture).toHaveBeenCalledTimes(1);
		}
		// The hung one is dropped at the cap, so nothing stays pending.
		await vi.advanceTimersByTimeAsync(CAPTURE_TIMEOUT_MS + 1);
		await settleCaptures();
	});

	it("a throwing handler: original error rethrown, ok false, error_code exception", async () => {
		const { server, cbs } = fakeServer();
		const { analytics, events } = fakeAnalytics();
		const boom = new Error("boom");
		instrumentTools(server, {
			analytics,
			client: http,
			distinctId: "d",
			auth: "authenticated",
		}).tool("events_list", "d", {}, async () => {
			throw boom;
		});
		await expect(cbs.get("events_list")?.({ q: SENTINEL })).rejects.toBe(boom);
		await settleCaptures();
		expect(events[0].properties).toMatchObject({
			tool: "events_list",
			layer: "b2b",
			ok: false,
			error_code: "exception",
		});
		expect(JSON.stringify(events)).not.toContain("SENTINEL");
	});

	it("composes with read-only: write tools stay hidden, reads still emit", async () => {
		stubUpstream();
		const { analytics, events } = fakeAnalytics();
		const client = await connect(
			{ apiUrl: "https://api.test", apiKey: "k", readOnly: true, client: http },
			{ analytics, client: http, distinctId: "d", auth: "authenticated" },
		);
		const names = (await client.listTools()).tools.map((t) => t.name);
		expect(names).toContain("whoami");
		expect(names).not.toContain("events_create");
		await client.callTool({ name: "whoami", arguments: {} });
		await client.close();
		await settleCaptures();
		expect(events.map((e) => e.properties.tool)).toEqual(["whoami"]);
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
		expect(decodeSession(forged)?.name).toBe(`-----${"y".repeat(59)}`);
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

	it("distinct id: HMAC of the key when authenticated, session id otherwise", () => {
		const id = distinctIdFor("ft_live_secret", "sess", SECRET);
		expect(id).toMatch(/^mcp_key_[0-9a-f]{24}$/);
		expect(id).not.toContain("secret");
		expect(distinctIdFor("ft_live_secret", "other", SECRET)).toBe(id);
		// Keyed: without the server secret the id cannot be recomputed.
		expect(distinctIdFor("ft_live_secret", "sess", "other-secret")).not.toBe(
			id,
		);
		expect(distinctIdFor(undefined, "sess", SECRET)).toBe("mcp_anon_sess");
	});
});

describe("hosted HTTP handler (end to end)", () => {
	let server: Server | undefined;
	afterEach(() => {
		server?.close();
		server = undefined;
	});

	/** Fresh handler + telemetry modules (env is read at import). */
	async function boot(token?: string) {
		vi.resetModules();
		vi.stubEnv("POSTHOG_PROJECT_TOKEN", token ?? "");
		vi.stubEnv("FT_API_URL", "https://api.test");
		vi.stubEnv("MCP_TOKEN_SECRET", SECRET);
		const { handleHttp } = await import("./handler");
		const { settleCaptures: settle } = await import("./telemetry");
		server = createServer(handleHttp);
		await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
		const { port } = server.address() as AddressInfo;
		return { origin: `http://127.0.0.1:${port}`, settle };
	}

	const base = {
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
	};

	function initialize(url: string, extra: Record<string, string> = {}) {
		return fetch(url, {
			method: "POST",
			headers: { ...base, ...extra },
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
	}

	function call(
		url: string,
		name: string,
		args: object,
		extra: Record<string, string> = {},
	) {
		return fetch(url, {
			method: "POST",
			headers: { ...base, "mcp-protocol-version": "2025-06-18", ...extra },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: { name, arguments: args },
			}),
		});
	}

	async function session(url: string) {
		const init = await initialize(url);
		expect(init.status).toBe(200);
		const sessionId = init.headers.get("mcp-session-id") ?? "";
		const res = await call(
			url,
			"public_events_get",
			{ slug: SENTINEL },
			{ "mcp-session-id": sessionId },
		);
		expect(res.status).toBe(200);
		return sessionId;
	}

	it("threads clientInfo from initialize to the X-FT-* headers and PostHog", async () => {
		const upstream = stubUpstream();
		const { origin, settle } = await boot("phc_test");
		const sessionId = await session(`${origin}/mcp/public`);
		await settle();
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
		const [init, toolCall] = sent;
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
		expect(toolCall.properties).toMatchObject({
			tool: "public_events_get",
			layer: "public",
			mcp_client_name: "claude-ai",
			ok: false,
			error_code: "not_found",
		});
		// Same anonymous id across the session's requests.
		expect(toolCall.distinctId).toBe(init.distinctId);
		expect(init.distinctId).toMatch(/^mcp_anon_/);
		expect(JSON.stringify(sent)).not.toContain("SENTINEL");
	});

	it("captures nothing without POSTHOG_PROJECT_TOKEN (headers still sent)", async () => {
		const upstream = stubUpstream();
		const { origin, settle } = await boot();
		await session(`${origin}/mcp/public`);
		await settle();
		expect(constructed).toHaveLength(0);
		expect(sent).toHaveLength(0);
		expect(upstream[0].headers.get("x-ft-client-name")).toBe("claude-ai");
	});

	// Pins the SDK's stateless behaviour: a missing or unreadable session id
	// is never a 400/404, the call goes through as an unknown client.
	it.each([
		["no session id", undefined],
		["garbage", "garbage"],
		[
			"ftms_ prefix, bad JSON",
			`ftms_${Buffer.from("not json").toString("base64url")}`,
		],
		["over 512 chars", `ftms_${"a".repeat(600)}`],
	])("tools/call with %s → 200, client unknown", async (_, sessionId) => {
		const upstream = stubUpstream();
		const { origin, settle } = await boot("phc_test");
		const res = await call(
			`${origin}/mcp/public`,
			"public_events_get",
			{ slug: "x" },
			sessionId ? { "mcp-session-id": sessionId } : {},
		);
		expect(res.status).toBe(200);
		await settle();
		expect(upstream).toHaveLength(1);
		expect(upstream[0].headers.get("x-ft-client")).toBe("mcp");
		expect(upstream[0].headers.get("x-ft-client-name")).toBeNull();
		expect(sent).toHaveLength(1);
		expect(sent[0].properties).toMatchObject({
			tool: "public_events_get",
			mcp_client_name: "unknown",
		});
	});

	it("DELETE /mcp with a session id → 405, not 400/404", async () => {
		const { origin } = await boot("phc_test");
		const init = await initialize(`${origin}/mcp/public`);
		const res = await fetch(`${origin}/mcp`, {
			method: "DELETE",
			headers: { "mcp-session-id": init.headers.get("mcp-session-id") ?? "" },
		});
		expect(res.status).toBe(405);
	});

	it("authenticated /mcp: HMAC key id stable across sessions, auth/layer b2b", async () => {
		stubUpstream();
		const { origin, settle } = await boot("phc_test");
		const token = seal(
			{ k: "ft_live_key", w: "", exp: Date.now() / 1000 + 3600 },
			SECRET,
			ACCESS_PREFIX,
		);
		const auth = { authorization: `Bearer ${token}` };
		const url = `${origin}/mcp`;
		const first = await initialize(url, auth);
		expect(first.status).toBe(200);
		const res = await call(
			url,
			"whoami",
			{},
			{ ...auth, "mcp-session-id": first.headers.get("mcp-session-id") ?? "" },
		);
		expect(res.status).toBe(200);
		const second = await initialize(url, auth);
		expect(second.headers.get("mcp-session-id")).not.toBe(
			first.headers.get("mcp-session-id"),
		);
		await settle();

		expect(sent.map((e) => e.event)).toEqual([
			"mcp_session_initialized",
			"mcp_tool_called",
			"mcp_session_initialized",
		]);
		const id = distinctIdFor("ft_live_key", "-", SECRET);
		expect(id).toMatch(/^mcp_key_/);
		for (const e of sent) expect(e.distinctId).toBe(id);
		expect(sent[0].properties).toMatchObject({
			auth: "authenticated",
			layer: "b2b",
			endpoint: "/mcp",
		});
		expect(sent[1].properties).toMatchObject({
			tool: "whoami",
			layer: "b2b",
			auth: "authenticated",
		});
		expect(JSON.stringify(sent)).not.toContain("ft_live_key");
	});

	it("/mcp/admin: layer admin, id by user, and the token in no event", async () => {
		const realFetch = globalThis.fetch;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input.url;
				return url.startsWith("https://api.test")
					? Response.json({ data: { userId: "user_1" } })
					: realFetch(input, init);
			}),
		);
		const { origin, settle } = await boot("phc_test");
		const url = `${origin}/mcp/admin`;
		const auth = { authorization: "Bearer ft_mcp_secret" };
		expect((await initialize(url, auth)).status).toBe(200);
		expect((await call(url, "admin_whoami", {}, auth)).status).toBe(200);
		await settle();
		const id = distinctIdFor("user_1", "-", SECRET);
		expect(sent.map((e) => [e.event, e.distinctId])).toEqual([
			["mcp_session_initialized", id],
			["mcp_tool_called", id],
		]);
		for (const e of sent)
			expect(e.properties).toMatchObject({
				layer: "admin",
				auth: "authenticated",
			});
		expect(JSON.stringify(sent)).not.toMatch(/ft_mcp_|user_1/);
	});
});
