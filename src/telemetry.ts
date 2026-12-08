import { createHash, randomBytes } from "node:crypto";
import type {
	McpServer,
	RegisteredTool,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import {
	type ClientInfo,
	type ClientTag,
	clientInfo,
	resolveClient,
	sanitize,
} from "./client-headers";
import { VERSION } from "./version";

/**
 * Server-side product analytics for the HOSTED MCP only (mcp.appfreeticket.com,
 * HTTP transport). Over stdio the server runs on the user's machine and sends
 * nothing beyond the X-FT-* headers to free-admin.
 *
 * Events (PostHog):
 *   mcp_session_initialized  one per MCP initialize
 *   mcp_tool_called          one per tool call that reached its handler
 *
 * Never captured: tool arguments, tool results, credentials, emails, ids other
 * than the workspace id the session is pinned to.
 *
 * Env: POSTHOG_PROJECT_TOKEN (unset → no-op), POSTHOG_HOST (default
 * https://us.i.posthog.com).
 */

export type Layer = "public" | "b2b" | "customer" | "admin";

/**
 * The credential layer of a tool, from its prefix (see INSTRUCTIONS in
 * src/server.ts): public_* anonymous B2C, customer_* buyer session (the
 * customer_community_* ones included), admin_* superadmin, the rest B2B.
 */
export function toolLayer(name: string): Layer {
	if (name.startsWith("public_")) return "public";
	if (name.startsWith("customer_")) return "customer";
	if (name.startsWith("admin_")) return "admin";
	return "b2b";
}

/** Sends one event. Never throws; resolves once sent (or given up). */
export interface Analytics {
	capture(
		event: string,
		distinctId: string,
		properties: Record<string, unknown>,
	): Promise<void>;
}

/** How long a capture may hold the response before it is dropped. */
export const CAPTURE_TIMEOUT_MS = 1500;

function timeout(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms).unref?.());
}

/**
 * The PostHog sink, or undefined (no-op) without POSTHOG_PROJECT_TOKEN.
 *
 * Serverless: the Vercel function may freeze as soon as the response ends, so
 * every event is sent with `captureImmediate` and AWAITED before the response
 * is written, capped at CAPTURE_TIMEOUT_MS so PostHog being slow never holds a
 * tool call for longer than that. posthog-node is imported lazily: stdio never
 * loads it.
 */
export function analyticsFromEnv(
	env: Record<string, string | undefined> = process.env,
): Analytics | undefined {
	const token = env.POSTHOG_PROJECT_TOKEN?.trim();
	if (!token) return undefined;
	const host = env.POSTHOG_HOST?.trim() || "https://us.i.posthog.com";
	let client:
		| Promise<{
				captureImmediate(m: {
					distinctId: string;
					event: string;
					properties: Record<string, unknown>;
				}): Promise<void>;
		  }>
		| undefined;
	return {
		async capture(event, distinctId, properties) {
			try {
				client ??= import("posthog-node").then(
					({ PostHog }) =>
						new PostHog(token, { host, flushAt: 1, flushInterval: 0 }),
				);
				const ph = await client;
				await Promise.race([
					ph.captureImmediate({ distinctId, event, properties }),
					timeout(CAPTURE_TIMEOUT_MS),
				]);
			} catch {
				// Analytics never breaks a tool call.
			}
		},
	};
}

/** Telemetry context of one MCP session (one HTTP request, stateless). */
export interface SessionTelemetry {
	analytics: Analytics;
	client: ClientTag;
	distinctId: string;
	auth: "anonymous" | "authenticated";
	workspaceId?: string;
}

/**
 * The PostHog distinct id. The sealed OAuth token carries the API key, not the
 * FreeTicket user id (getting it would cost a /me call per request), so an
 * authenticated session is identified by a one-way hash of its key: stable
 * across the connection's requests, never reversible to the key. Anonymous
 * sessions use the random id of their MCP session. Person profiles are off
 * for both (`$process_person_profile: false`).
 */
export function distinctIdFor(
	apiKey: string | undefined,
	sessionId: string,
): string {
	if (apiKey)
		return `mcp_key_${createHash("sha256").update(apiKey).digest("hex").slice(0, 24)}`;
	return `mcp_anon_${sessionId}`;
}

function baseProps(t: SessionTelemetry): Record<string, unknown> {
	const { name, version } = resolveClient(t.client);
	return {
		mcp_client_name: name ?? "unknown",
		mcp_client_version: version ?? null,
		server_version: VERSION,
		transport: t.client.transport,
		auth: t.auth,
		...(t.workspaceId ? { workspace_id: t.workspaceId } : {}),
		$process_person_profile: false,
	};
}

/** `error.code` of a failed tool result (our structured errors), if any. */
export function errorCode(result: unknown): string | undefined {
	const r = result as
		| { isError?: boolean; content?: { type?: string; text?: string }[] }
		| undefined;
	if (!r?.isError) return undefined;
	const text = r.content?.find((c) => c?.type === "text")?.text;
	try {
		const code = (JSON.parse(text ?? "") as { error?: { code?: unknown } })
			.error?.code;
		return sanitize(code, 64) ?? "tool_error";
	} catch {
		return "tool_error";
	}
}

/**
 * Wraps every tool registered through the returned view so each call emits
 * `mcp_tool_called`. HTTP only: over stdio (the user's machine) the server is
 * returned untouched. Only the tool name and the outcome are read — the
 * arguments and the result never reach the event.
 */
export function instrumentTools(
	server: McpServer,
	t: SessionTelemetry,
): McpServer {
	if (t.client.transport !== "http") return server;
	const wrap =
		(name: string, cb: (...a: unknown[]) => unknown) =>
		async (...a: unknown[]) => {
			const start = performance.now();
			let result: unknown;
			let thrown: unknown;
			let failed = false;
			try {
				result = await cb(...a);
			} catch (e) {
				thrown = e;
				failed = true;
			}
			const code = failed ? "exception" : errorCode(result);
			await t.analytics.capture("mcp_tool_called", t.distinctId, {
				...baseProps(t),
				tool: name,
				layer: toolLayer(name),
				ok: code === undefined,
				...(code ? { error_code: code } : {}),
				duration_ms: Math.round(performance.now() - start),
			});
			if (failed) throw thrown;
			return result;
		};
	const wrapLast =
		<A extends unknown[]>(fn: (...a: A) => RegisteredTool) =>
		(...args: A) => {
			const i = args.length - 1;
			const name = args[0];
			if (typeof name === "string" && typeof args[i] === "function")
				args[i] = wrap(
					name,
					args[i] as (...a: unknown[]) => unknown,
				) as A[number];
			return fn(...args);
		};
	return new Proxy(server, {
		get(target, prop, receiver) {
			if (prop === "tool") return wrapLast(target.tool.bind(target) as never);
			if (prop === "registerTool")
				return wrapLast(target.registerTool.bind(target) as never);
			return Reflect.get(target, prop, receiver);
		},
	});
}

/** `mcp_session_initialized`, sent on an MCP initialize. */
export function captureSessionInitialized(
	t: SessionTelemetry,
	extra: {
		protocolVersion?: unknown;
		endpoint: string;
		readOnly: boolean;
		customerSession: boolean;
	},
): Promise<void> {
	if (t.client.transport !== "http") return Promise.resolve();
	return t.analytics.capture("mcp_session_initialized", t.distinctId, {
		...baseProps(t),
		protocol_version: sanitize(extra.protocolVersion, 32) ?? null,
		layer: t.auth === "authenticated" ? "b2b" : "public",
		endpoint: extra.endpoint,
		read_only: extra.readOnly,
		customer_session: extra.customerSession,
	});
}

// ── MCP session id ─────────────────────────────────────────────────────────

/**
 * The hosted server is stateless (a new McpServer per request), so clientInfo
 * — sent once, in initialize — would be lost by the first tools/call. The
 * initialize response carries an `Mcp-Session-Id` that encodes it plus a
 * random id; clients MUST echo it on every later request (Streamable HTTP),
 * which brings the client name back on each call. The SDK does not validate
 * session ids in stateless mode, so a client that drops it still works — its
 * calls are just reported as `unknown`. Not a credential: it is untrusted
 * input, decoded defensively and sanitized like the original clientInfo.
 */
export interface McpSession extends ClientInfo {
	id: string;
}

const SESSION_PREFIX = "ftms_";
const SESSION_ID = /^[A-Za-z0-9_-]{8,32}$/;

export function newSession(info: ClientInfo): McpSession {
	return { id: randomBytes(12).toString("base64url"), ...info };
}

export function encodeSession(s: McpSession): string {
	return (
		SESSION_PREFIX +
		Buffer.from(JSON.stringify({ i: s.id, n: s.name, v: s.version })).toString(
			"base64url",
		)
	);
}

export function decodeSession(raw: unknown): McpSession | undefined {
	if (
		typeof raw !== "string" ||
		!raw.startsWith(SESSION_PREFIX) ||
		raw.length > 512
	)
		return undefined;
	try {
		const o = JSON.parse(
			Buffer.from(raw.slice(SESSION_PREFIX.length), "base64url").toString(
				"utf8",
			),
		) as { i?: unknown; n?: unknown; v?: unknown };
		if (typeof o.i !== "string" || !SESSION_ID.test(o.i)) return undefined;
		return { id: o.i, ...clientInfo({ name: o.n, version: o.v }) };
	} catch {
		return undefined;
	}
}

/** The params of the initialize message in a JSON-RPC body, if there is one. */
export function initializeParams(
	body: unknown,
): { clientInfo?: unknown; protocolVersion?: unknown } | undefined {
	const msgs = Array.isArray(body) ? body : [body];
	for (const m of msgs) {
		if (
			m &&
			typeof m === "object" &&
			(m as { method?: unknown }).method === "initialize"
		) {
			const p = (m as { params?: unknown }).params;
			return p && typeof p === "object"
				? (p as { clientInfo?: unknown; protocolVersion?: unknown })
				: {};
		}
	}
	return undefined;
}
