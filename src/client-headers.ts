import type { Client } from "@hey-api/client-fetch";
import { VERSION } from "./version";

/**
 * Who is calling free-admin, sent on every request so free-admin (and its
 * PostHog `api_request` event) can tell the MCP apart from the CLI and see
 * which AI client is connected. Only these identifiers travel: never tool
 * arguments, ids or credentials.
 *
 *   X-FT-Client          "mcp"
 *   X-FT-Client-Name     the MCP client's clientInfo.name (initialize)
 *   X-FT-Client-Version  the MCP client's clientInfo.version
 *   X-FT-Server-Version  this server's version
 *   X-FT-Transport       "http" | "stdio"
 */
export type Transport = "http" | "stdio";

export interface ClientInfo {
	name?: string;
	version?: string;
}

/**
 * The connecting client, per session. Over HTTP the name and version are known
 * before the server is built (initialize body or the session id); over stdio
 * they arrive with `initialize` after the server is up, so `info` reads them
 * lazily from the SDK.
 */
export interface ClientTag extends ClientInfo {
	transport: Transport;
	info?: () => { name?: unknown; version?: unknown } | undefined;
}

export const CLIENT_NAME_MAX = 64;
export const CLIENT_VERSION_MAX = 32;

/**
 * A header-safe value: whitespace collapsed, then every character outside
 * [A-Za-z0-9._ -] replaced with "-", truncated to `max`. Empty → undefined.
 * Same charset free-admin accepts for these headers (it nulls anything else,
 * free-admin#1423), so the PostHog `mcp_client_name` and free-admin's
 * `api_request` agree; fetch would also throw on non-Latin-1 values.
 */
export function sanitize(v: unknown, max: number): string | undefined {
	if (typeof v !== "string") return undefined;
	const s = v
		.replace(/\s+/g, " ")
		.replace(/[^A-Za-z0-9._ -]/g, "-")
		.trim()
		.slice(0, max)
		.trim();
	return s || undefined;
}

/** clientInfo from an MCP initialize (untrusted), sanitized and truncated. */
export function clientInfo(raw: unknown): ClientInfo {
	const o =
		raw && typeof raw === "object"
			? (raw as { name?: unknown; version?: unknown })
			: {};
	const out: ClientInfo = {};
	const name = sanitize(o.name, CLIENT_NAME_MAX);
	const version = sanitize(o.version, CLIENT_VERSION_MAX);
	if (name) out.name = name;
	if (version) out.version = version;
	return out;
}

/** The client's name and version right now (static, or read lazily). */
export function resolveClient(tag?: ClientTag): ClientInfo {
	if (!tag) return {};
	if (tag.name || tag.version)
		return clientInfo({ name: tag.name, version: tag.version });
	return clientInfo(tag.info?.());
}

/** The X-FT-* headers for one request. */
export function clientHeaders(tag?: ClientTag): Record<string, string> {
	const h: Record<string, string> = {
		"X-FT-Client": "mcp",
		"X-FT-Server-Version": VERSION,
	};
	if (!tag) return h;
	h["X-FT-Transport"] = tag.transport;
	const { name, version } = resolveClient(tag);
	if (name) h["X-FT-Client-Name"] = name;
	if (version) h["X-FT-Client-Version"] = version;
	return h;
}

/**
 * Adds the X-FT-* headers to every request of a generated client, computed at
 * request time (over stdio the client name is only known after initialize).
 */
export function withClientHeaders<C extends Client>(
	client: C,
	tag?: ClientTag,
): C {
	client.interceptors.request.use((request) => {
		for (const [k, v] of Object.entries(clientHeaders(tag)))
			request.headers.set(k, v);
		return request;
	});
	return client;
}
