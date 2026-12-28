import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Client, createClient, createConfig } from "@hey-api/client-fetch";
import { type ClientTag, withClientHeaders } from "./client-headers";

/**
 * Credentials for one session. Over stdio they come from env and config; over
 * remote HTTP they come from the request (never from disk) — which is why the
 * clients are built per session and there is no global singleton shared
 * across tenants.
 */
export interface Creds {
	apiUrl: string;
	// Absent = anonymous session: the public B2C tools only (public_*). With a
	// key the B2B tools are added; with an adminToken or adminSession, the
	// admin_* ones (the hosted server only fills in adminToken, on /mcp/admin,
	// with the OAuth token of the request).
	apiKey?: string;
	workspaceId?: string;
	/** Platform service token (PAT) or, on /mcp/admin, free-admin's OAuth access
	 * token. Sent as `Authorization: Bearer`; wins over adminSession. */
	adminToken?: string;
	/** SUPER_ADMIN better-auth session, sent as a cookie. */
	adminSession?: string;
	adminApiUrl?: string;
	/**
	 * Buyer session (headless SSO / buyer OTP), sent as `X-Customer-Session`.
	 * Enables the customer_* layer. It is a credential, never a tool argument:
	 * the buyer's token must not pass through the model context.
	 */
	customerSession?: string;
	/** Read-only connection (OAuth scope `read`): only readOnly tools register. */
	readOnly?: boolean;
	/**
	 * The connecting MCP client and transport, sent to free-admin as the X-FT-*
	 * headers on every call (src/client-headers.ts). Not a credential.
	 */
	client?: ClientTag;
}

interface CliFile {
	apiUrl?: string;
	apiKey?: string;
	workspaceId?: string;
	activeAccount?: string;
	accounts?: Record<
		string,
		{ apiKey?: string; apiUrl?: string; workspaceId?: string }
	>;
}

/**
 * Config shared with the `ft` CLI: env > ~/.freeticket/config.json > default.
 * That way `ft login` (the browser device flow) also authenticates the MCP over
 * stdio. Reads both layouts the CLI writes: the legacy top-level `apiKey`, and
 * the multi-account one (`accounts`, pinned by `activeAccount`, or the only
 * stored account). With several accounts and none pinned, no key is in effect
 * — the same rule as the CLI.
 *
 * The file is plaintext JSON (mode 0600, written by the CLI): the OS keychain
 * is not used because the CLI does not store there. Tracked in
 * AppFreeticket/freeticket-cli#57.
 */
export function cliConfig(raw?: string): {
	apiUrl?: string;
	apiKey?: string;
	workspaceId?: string;
} {
	let file: CliFile;
	try {
		file = JSON.parse(
			raw ??
				readFileSync(join(homedir(), ".freeticket", "config.json"), "utf8"),
		);
	} catch {
		return {};
	}
	if (!file || typeof file !== "object") return {};
	if (file.apiKey)
		return {
			apiUrl: file.apiUrl,
			apiKey: file.apiKey,
			workspaceId: file.workspaceId,
		};
	const accounts = Object.values(file.accounts ?? {});
	const only = file.activeAccount
		? file.accounts?.[file.activeAccount]
		: accounts.length === 1
			? accounts[0]
			: undefined;
	return {
		apiUrl: only?.apiUrl ?? file.apiUrl,
		apiKey: only?.apiKey,
		workspaceId: only?.workspaceId,
	};
}

/** Normalizes the base: accepts FT_API_URL with or without /api/v1 (older versions). */
export function normalizeApiUrl(raw: string): string {
	return raw.replace(/\/$/, "").replace(/\/api\/v1$/, "");
}

/**
 * Credentials for the stdio entrypoint (local). It always returns something:
 * without FT_API_KEY the server starts in anonymous mode (public B2C tools only).
 */
export function credsFromEnv(): Creds {
	const stored = cliConfig();
	return {
		apiUrl: normalizeApiUrl(
			process.env.FT_API_URL ??
				stored.apiUrl ??
				"https://admin.appfreeticket.com",
		),
		apiKey: process.env.FT_API_KEY ?? stored.apiKey,
		workspaceId: process.env.FT_WORKSPACE_ID ?? stored.workspaceId,
		adminToken: process.env.FT_ADMIN_TOKEN?.trim() || undefined,
		adminSession: process.env.FT_ADMIN_SESSION,
		adminApiUrl: process.env.FT_ADMIN_API_URL,
		customerSession: process.env.FT_CUSTOMER_SESSION || undefined,
		readOnly: process.env.FT_READ_ONLY === "1" || undefined,
	};
}

/** Isolated B2B client for one session (Bearer + workspace). */
export function makeB2bClient(c: Creds): Client {
	return withClientHeaders(
		createClient(
			createConfig({
				baseUrl: `${c.apiUrl}/api/v1`,
				headers: {
					Authorization: `Bearer ${c.apiKey}`,
					...(c.workspaceId ? { "X-Workspace-Id": c.workspaceId } : {}),
				},
			}),
		),
		c.client,
	);
}

/**
 * Isolated buyer client: `X-Customer-Session` and nothing else. The B2B API key
 * never rides along — the buyer layer and the workspace layer do not mix
 * (/api/v1/customer/* takes the key as optional, and a non-enterprise key
 * would turn every call into a 403).
 */
export function makeCustomerClient(c: Creds): Client {
	return withClientHeaders(
		createClient(
			createConfig({
				baseUrl: `${c.apiUrl}/api/v1`,
				headers: { "X-Customer-Session": c.customerSession ?? "" },
			}),
		),
		c.client,
	);
}

/** Isolated public B2C client (no auth). Catalogue plus anonymous checkout. */
export function makePublicClient(apiUrl: string, tag?: ClientTag): Client {
	return withClientHeaders(
		createClient(createConfig({ baseUrl: `${apiUrl}/api/public` })),
		tag,
	);
}

/**
 * The session under both names better-auth gives the cookie: `__Secure-` over
 * https (production), bare over http (local). The API only reads its own.
 */
const adminCookie = (session = "") =>
	["__Secure-better-auth.session_token", "better-auth.session_token"]
		.map((name) => `${name}=${session}`)
		.join("; ");

/**
 * Isolated superadmin client. Same order as the CLI: the service token as a
 * Bearer, else the SUPER_ADMIN session cookie. Never both: with a Bearer the
 * API does not fall back to the cookie, so a bad token is a 401.
 */
export function makeAdminClient(c: Creds): Client {
	return withClientHeaders(
		createClient(
			createConfig({
				baseUrl: c.adminApiUrl ?? `${c.apiUrl}/api/admin`,
				headers: c.adminToken
					? { Authorization: `Bearer ${c.adminToken}` }
					: { Cookie: adminCookie(c.adminSession) },
			}),
		),
		c.client,
	);
}

/** The CallToolResult shape every tool here returns. */
export interface ToolResult {
	content: { type: "text"; text: string }[];
	structuredContent?: { data: unknown; truncated?: TruncationNote };
	isError?: boolean;
	// The SDK's callback type carries an index signature.
	[key: string]: unknown;
}

/**
 * Budget for the text a tool hands the model, in characters (~6k tokens).
 * Above it the largest list in the payload is cut by whole items and a
 * `truncated` note says how many were shown and how to get the rest. One
 * constant on purpose: it is the knob, not a per-tool setting.
 */
export const MAX_TEXT_CHARS = 25_000;

/** Note appended to a payload that went over `MAX_TEXT_CHARS`. */
export interface TruncationNote {
	shown: number;
	total: number;
	field: string;
	hint: string;
}

/** How deep `largestArray` looks for a list inside nested objects. */
const MAX_LIST_DEPTH = 4;

type ListPath = { path: string[]; items: unknown[] };

/**
 * Every non-empty array reachable through plain objects (not through other
 * arrays), up to `MAX_LIST_DEPTH` levels: `{ data: [...] }`,
 * `{ data: { events: [...] } }`, a bare array (path `[]`).
 */
function arrays(payload: unknown, path: string[] = []): ListPath[] {
	if (Array.isArray(payload))
		return payload.length ? [{ path, items: payload }] : [];
	if (!payload || typeof payload !== "object" || path.length >= MAX_LIST_DEPTH)
		return [];
	return Object.entries(payload).flatMap(([k, v]) => arrays(v, [...path, k]));
}

/**
 * The lists worth cutting, in the order to try them: the primary list first
 * (top-level `data` when it is an array — the `{ data, page }` envelope and
 * the fan-out's `{ data, errors }`, so a long `errors` never wins over the
 * rows), then the heaviest array at any depth.
 */
function cutCandidates(payload: unknown): ListPath[] {
	const all = arrays(payload);
	const primary = all.find((a) => a.path.length === 1 && a.path[0] === "data");
	const heaviest = all
		.map((a) => ({ a, size: JSON.stringify(a.items).length }))
		.sort((x, y) => y.size - x.size)[0]?.a;
	return [primary, heaviest].filter(
		(a, i, xs): a is ListPath => !!a && xs.indexOf(a) === i,
	);
}

/** Immutably replaces the array at `path` (`[]` = the payload itself). */
function setAt(node: unknown, path: string[], items: unknown[]): unknown {
	if (path.length === 0) return items;
	const [head, ...rest] = path;
	const obj = node as Record<string, unknown>;
	return { ...obj, [head]: setAt(obj[head], rest, items) };
}

function withItems(
	payload: unknown,
	path: string[],
	items: unknown[],
	note: TruncationNote,
	paginated: boolean,
): unknown {
	if (path.length === 0) return { data: items, truncated: note };
	const out = setAt(payload, path, items) as Record<string, unknown>;
	// The API's nextCursor points past the END of the full page: following it
	// would silently skip the rows that were cut. Drop it and keep hasMore
	// true; the hint says how to get an exact cursor (same call, smaller limit).
	if (paginated)
		out.page = {
			...(out.page as object),
			nextCursor: null,
			hasMore: true,
		};
	return { ...out, truncated: note };
}

/** Cuts to at most `room` UTF-16 units without splitting a surrogate pair. */
export function sliceCodePoints(s: string, room: number): string {
	let out = s.slice(0, Math.max(0, room));
	const last = out.charCodeAt(out.length - 1);
	if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
	return out;
}

/** A fixed recovery hint, or one built from how many items fit. */
export type Hint = string | ((shown: number, total: number) => string);

/**
 * Serializes the payload as compact JSON, never above `max` chars. Always
 * valid JSON: it cuts whole array items (binary search on how many fit), and
 * if not even that is enough it falls back to a string preview inside a valid
 * object. `hint` overrides the default recovery hint (the fan-out has no
 * cursor, for instance).
 */
export function capJson(
	payload: unknown,
	opts: { max?: number; hint?: Hint } = {},
): { text: string; payload: unknown; truncated?: TruncationNote } {
	const max = opts.max ?? MAX_TEXT_CHARS;
	const text = JSON.stringify(payload) ?? "null";
	if (text.length <= max) return { text, payload };

	const candidates = cutCandidates(payload);
	const paginated =
		!!payload &&
		!Array.isArray(payload) &&
		typeof payload === "object" &&
		(payload as { page?: unknown }).page != null &&
		typeof (payload as { page?: unknown }).page === "object";
	const note = (
		list: ListPath,
		shown: number,
		total: number,
	): TruncationNote => ({
		shown,
		total,
		field: list.path.length ? list.path.join(".") : "data",
		hint:
			typeof opts.hint === "function"
				? opts.hint(shown, total)
				: (opts.hint ??
					(paginated
						? `Response cut to ${shown} of ${total} items (cap ~${max} characters); page.nextCursor was nulled because it would skip the cut rows. To continue without losing rows: repeat this same call with the same \`cursor\` you used (none if it was the first page) and \`limit: ${Math.max(1, shown)}\`; that response carries the exact page.nextCursor to continue. Or narrow with the tool filters.`
						: `Response cut to ${shown} of ${total} items (cap ~${max} characters). This tool does not paginate: narrow with its filters (event, date, from/to range, status) to get fewer rows.`)),
	});

	for (const list of candidates) {
		const total = list.items.length;
		let lo = 1;
		let hi = total - 1;
		let best: { text: string; payload: unknown; note: TruncationNote } | null =
			null;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			const n = note(list, mid, total);
			const candidate = withItems(
				payload,
				list.path,
				list.items.slice(0, mid),
				n,
				paginated,
			);
			const t = JSON.stringify(candidate);
			if (t.length <= max) {
				best = { text: t, payload: candidate, note: n };
				lo = mid + 1;
			} else hi = mid - 1;
		}
		if (best)
			return { text: best.text, payload: best.payload, truncated: best.note };
	}

	// No list to cut, or one single item already over budget.
	const list = candidates[0];
	const n: TruncationNote = {
		shown: 0,
		total: list?.items.length ?? 1,
		field: list?.path.length ? list.path.join(".") : "data",
		hint:
			typeof opts.hint === "string"
				? opts.hint
				: `Response too large (${text.length} characters, cap ~${max}). Only the beginning is shown as text: ask for a single resource (*_get) or narrow with filters.`,
	};
	const shell = { truncated: n, preview: "" };
	// Escaping (quotes, backslashes, control chars) can grow the preview once
	// serialized: shrink by the overflow until it fits.
	let room = Math.max(0, max - JSON.stringify(shell).length);
	let out = shell;
	let serialized = JSON.stringify(shell);
	while (room > 0) {
		out = { ...shell, preview: sliceCodePoints(text, room) };
		serialized = JSON.stringify(out);
		if (serialized.length <= max) break;
		room -= Math.max(1, serialized.length - max);
	}
	return { text: serialized, payload: out, truncated: n };
}

/** A success result: compact, capped text. No structuredContent here — see `withStructured`. */
export function okResult(payload: unknown, opts?: { hint?: Hint }): ToolResult {
	return { content: [{ type: "text", text: capJson(payload, opts).text }] };
}

/**
 * Adds `structuredContent` (what the MCP Apps view in src/ui.ts reads) to a
 * result, parsed back from its own capped text. Only the tools with a view get
 * it: the extension keeps structuredContent out of the model's context, but a
 * host without the extension may not, so the rest of the tools ship the text
 * only and the payload is never sent twice to the model. Wrapped in `{ data }`
 * because the spec requires an object and a list is an array.
 */
export function withStructured(r: ToolResult): ToolResult {
	if (r.isError || r.structuredContent !== undefined) return r;
	const text = r.content.find((c) => c.type === "text")?.text;
	if (text === undefined) return r;
	try {
		const parsed = JSON.parse(text) as unknown;
		const truncated =
			parsed && typeof parsed === "object" && "truncated" in parsed
				? (parsed as { truncated: TruncationNote }).truncated
				: undefined;
		// The preview fallback is a string cut of the JSON, not data: the view
		// shows it as text, next to the note.
		const data =
			truncated && "preview" in (parsed as object)
				? (parsed as { preview: string }).preview
				: unwrapEnvelope(parsed);
		return {
			...r,
			structuredContent: truncated ? { data, truncated } : { data },
		};
	} catch {
		return r;
	}
}

// ── Errors ─────────────────────────────────────────────────────────────────

type ApiErrorBody = {
	error?: {
		code?: string;
		message?: string;
		retryable?: boolean;
		details?: unknown;
	};
};

/** Field errors from a validation `details` (zod issues or `{ field: msg }`). */
function fieldErrors(details: unknown): string[] {
	if (Array.isArray(details)) {
		return details
			.map((d) => {
				if (!d || typeof d !== "object") return String(d);
				const o = d as { path?: unknown; field?: unknown; message?: unknown };
				const where = Array.isArray(o.path)
					? o.path.join(".")
					: (o.field ?? o.path ?? "");
				return where ? `${where}: ${o.message ?? ""}` : String(o.message ?? "");
			})
			.filter(Boolean);
	}
	if (details && typeof details === "object") {
		return Object.entries(details as Record<string, unknown>).map(
			([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : String(v)}`,
		);
	}
	return [];
}

/**
 * Next step for the errors the contract names: the status alone misleads (a
 * 401 `WORKSPACE_DELETED` is not fixed by logging in again). Same codes as
 * `ft` (freeticket-cli, src/lib/api.ts), worded for tools.
 */
export const CODE_HINTS: Record<string, string> = {
	WORKSPACE_DELETED:
		"That workspace was deleted. See the ones still available with `whoami`; reconnecting to the same one will not help.",
	READ_ONLY_KEY:
		"This credential can only read. Ask the user to reconnect with write permission.",
	SECTION_FORBIDDEN:
		"The user's access to this workspace does not include this section. An administrator has to grant it.",
	ACCESS_EXPIRED:
		"The user's access to this workspace has expired. An administrator has to renew it.",
	EVENT_SCOPE_FORBIDDEN:
		"This key is limited to specific events and this is outside them.",
	IDENTITY_VERIFICATION_REQUIRED:
		"Paid tickets need the workspace's identity verification approved: the user completes it in the dashboard. Then check the event before repeating this.",
	SEAT_MAP_CATEGORIES_UNCOVERED:
		"Create a ticket type for each zone in `details.zones`, or have the user block its seats, then retry.",
	SEATSIO_INVALID:
		"Every seated date needs its ticket types mapped to categories of its seat map (`seatsioCategoryKey`). Fix the mapping and retry.",
	SEAT_NOT_AVAILABLE:
		"Another sale took that seat (`details.seat`) and nothing was created. Choose other seats.",
	MANUAL_REFUND_REQUIRED:
		"Nothing was refunded. This refund is done by hand from the dashboard.",
	TICKET_VOIDED:
		"The organizer voided this ticket: it does not open the door and that cannot be undone. Do not retry.",
	SELF_ACCESS:
		"Nobody can change their own access. Another administrator has to do it.",
	ACCESS_CHANGED:
		"Nothing was written: someone changed this access after you read it. Read `staff_access_get` again, redo the change on top of it and send the new `revision`.",
	INVALID_SOCIAL_URL:
		"Nothing was written. Send the handle, `@handle` or a URL of that same network; Spotify has no handles: its URL, `artist/<id>` or the 22-character artist id.",
	ALREADY_HAS_ACCESS:
		"This user already belongs to a workspace: an administrator of the other one has to add them there.",
	CONFIRMATION_REQUIRED:
		"Nothing changed. Tell the person what this will do (`message`) and wait for their yes; to turn a flow on or resume all automations, first show them the figures of `admin_automations_flows_simulate` and the texts that will go out. Only then repeat it with `confirm: true`. Do not add it on your own.",
	COUNT_CHANGED:
		"Nothing was turned on: the figures are no longer the ones the person approved. Run `admin_automations_flows_simulate` again (to resume everything, also `admin_automations_settings`), show them the new figures and ask again: the earlier yes does not cover them. Never retry with the numbers of this error.",
	FLOW_INCOMPLETE:
		"The flow is still off. Fix what `details` lists (`admin_automations_steps_*`, `admin_automations_flows_update`), check that `problems` is empty in `admin_automations_flows_get`, then simulate and ask the person again.",
	STALE_VERSION:
		"Nothing was written: someone changed it after you read it. Read it again with its *_get, redo the change on top and send the new `updatedAt`. If you were turning a flow on, simulate again, show the person the new figures and ask again.",
	STEP_HAS_MESSAGES:
		"This step already sent messages, so it cannot be deleted. Turn it off with `admin_automations_steps_set_enabled`.",
	TEMPLATE_IN_USE:
		"A flow uses this template: `usage` in `admin_automations_templates_get` says which. Change the template of that step first.",
	SLUG_TAKEN: "That slug is already in use. Choose another one.",
	INVALID_CURSOR:
		"That cursor is not valid here. Start again without `cursor`.",
	IDEMPOTENCY_KEY_REUSED:
		"That idempotency key was already used for a different request. Use a new one only for a new operation.",
};

/**
 * Recovery hint per HTTP status: what the agent should do next instead of
 * retrying blindly. `retryable` comes from the server's envelope when present
 * (free-admin's source of truth, src/lib/api/http.ts); the status table is the
 * fallback for bodies without it.
 */
export function recoveryHint(
	status: number | undefined,
	body: ApiErrorBody,
	retryAfter?: number,
): { hint: string; retryable: boolean } {
	const details = body.error?.details as
		{ activeWorkspaceId?: string; activeWorkspaceName?: string } | undefined;
	if (status === undefined)
		return {
			retryable: true,
			hint: "Network failure (DNS, timeout or TLS) before any response. It is transient: retry in a few seconds.",
		};
	if (status === 401)
		return {
			retryable: false,
			hint: "Invalid or expired credential. Authenticate again (`ft login`, or reconnect the MCP server to repeat the login) or check FT_API_KEY. For admin_* tools: on the hosted connector, reconnect it and sign in again; over stdio, check FT_ADMIN_TOKEN and replace a revoked or expired one (`ft admin tokens create`). Retrying as-is will not help.",
		};
	if (status === 403) {
		const ws =
			details?.activeWorkspaceName || details?.activeWorkspaceId
				? ` Active workspace: ${details.activeWorkspaceName ?? ""}${details.activeWorkspaceId ? ` (${details.activeWorkspaceId})` : ""}.`
				: "";
		return {
			retryable: false,
			hint: `Forbidden: the API key may be read-only (scope) or your role in that workspace is not enough.${ws} Check with \`whoami\` which workspaces you reach and with which role; if the resource belongs to another one, repeat with \`workspace\`.`,
		};
	}
	if (status === 404)
		return {
			retryable: false,
			hint: "Nothing with that id in this workspace. Check the id: look it up with the resource's *_list tool (e.g. `sales_list`, `events_list`), or with `workspace` if it lives in another workspace.",
		};
	if (status === 409)
		return {
			retryable: false,
			hint: "Conflict with the current state (already exists, already processed or changed meanwhile). Re-read the resource with its *_get before deciding; do not repeat the write blindly.",
		};
	if (status === 400 || status === 422) {
		const fields = fieldErrors(body.error?.details);
		return {
			retryable: false,
			hint: fields.length
				? `Validation failed. Fix these fields and retry: ${fields.join("; ")}.`
				: `Validation failed: ${body.error?.message ?? "check the parameters"}. Fix and retry.`,
		};
	}
	if (status === 429)
		return {
			retryable: true,
			hint: `Rate limit reached. Wait ${retryAfter ?? 30} s and retry the same call.`,
		};
	if (status >= 500)
		return {
			retryable: body.error?.retryable ?? true,
			hint: "FreeTicket server error (transient). Retry in a few seconds; if it persists, report it with the time and the tool used.",
		};
	return {
		retryable: body.error?.retryable ?? false,
		hint: body.error?.message ?? `HTTP ${status}`,
	};
}

function parseRetryAfter(h: string | null | undefined): number | undefined {
	if (!h) return undefined;
	const n = Number(h);
	if (Number.isFinite(n)) return Math.max(1, Math.ceil(n));
	const at = Date.parse(h);
	return Number.isNaN(at)
		? undefined
		: Math.max(1, Math.ceil((at - Date.now()) / 1000));
}

/**
 * The isError result: the API's envelope as-is (so `error.code` is still there
 * to branch on), plus `status`, `retryable`, `retryAfterSeconds` and `hint`.
 */
export function errorResult(
	status: number | undefined,
	raw: unknown,
	retryAfterHeader?: string | null,
): ToolResult {
	const body: ApiErrorBody =
		raw && typeof raw === "object" && "error" in raw
			? (raw as ApiErrorBody)
			: {
					error: {
						code: status === undefined ? "network_error" : `HTTP_${status}`,
						message:
							typeof raw === "string" ? raw.slice(0, 500) : JSON.stringify(raw),
					},
				};
	const err =
		body.error && typeof body.error === "object"
			? body.error
			: { code: String(body.error) };
	const retryAfterSeconds = parseRetryAfter(retryAfterHeader);
	const { hint: byStatus, retryable } = recoveryHint(
		status,
		body,
		retryAfterSeconds,
	);
	const code = err.code ?? "";
	const hint = Object.hasOwn(CODE_HINTS, code) ? CODE_HINTS[code] : byStatus;
	const payload = {
		error: {
			...err,
			retryable: err.retryable ?? retryable,
			...(status === undefined ? {} : { status }),
			...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
			hint,
		},
	};
	return {
		isError: true,
		content: [{ type: "text", text: capJson(payload).text }],
	};
}

/**
 * A raw `fetch` Response that failed (no generated client in between, e.g.
 * the 302 signed downloads): same mapping as `run()`.
 */
export async function httpErrorResult(res: Response): Promise<ToolResult> {
	const text = await res.text().catch(() => "");
	let body: unknown = text;
	try {
		body = JSON.parse(text);
	} catch {
		// Not JSON: keep the raw text.
	}
	return errorResult(res.status, body, res.headers.get("retry-after"));
}

type SdkResult = { data?: unknown; error?: unknown; response?: Response };

/**
 * An MCP result from a generated SDK call: the envelope's data as compact,
 * capped JSON — or its error with a recovery hint.
 */
export async function run(p: Promise<SdkResult>): Promise<ToolResult> {
	// @hey-api/client-fetch only populates `r.error` when there WAS an HTTP
	// response. A transport failure (DNS, timeout, TLS, abort) rejects the
	// promise; without this catch the agent saw a different shape for the same
	// failure and could not branch on a code (issue #12).
	let r: SdkResult;
	try {
		r = await p;
	} catch (e) {
		return errorResult(undefined, {
			error: {
				code: "network_error",
				message: e instanceof Error ? e.message : String(e),
				retryable: true,
			},
		});
	}
	if (r.error !== undefined)
		return errorResult(
			r.response?.status,
			r.error,
			r.response?.headers?.get("retry-after"),
		);
	return okResult(r.data);
}

/** `{ data, page }` → `data`. The view wants the rows, not the envelope. */
function unwrapEnvelope(d: unknown): unknown {
	if (d && typeof d === "object" && "data" in d)
		return (d as { data: unknown }).data;
	return d;
}
