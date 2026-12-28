import { createClient, createConfig } from "@hey-api/client-fetch";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildServer } from "../server";
import { registerB2bTools } from "./b2b";
import { registerB2bWriteTools } from "./b2b-writes";

/**
 * Invokes the registered callback of the tools whose request is easy to get
 * wrong (two path ids, a full-replace body, a header-borne buyer session) and
 * checks the HTTP request that reaches the network. The annotation and
 * coverage tests only prove the tool exists; a swapped `id`/`itemId` or a
 * session leaked into the body would pass both and hit the wrong ticket.
 *
 * Boundary: real tool code and real generated SDK; `fetch` is a fake that
 * records the Request and answers 200 `{}`.
 */
type Captured = {
	method: string;
	url: string;
	headers: Headers;
	body: unknown;
};

function setup() {
	const calls: Captured[] = [];
	const fetch = async (input: Request | string | URL, init?: RequestInit) => {
		const req = new Request(input, init);
		const text = await req.text();
		calls.push({
			method: req.method,
			url: req.url,
			headers: req.headers,
			body: text ? JSON.parse(text) : undefined,
		});
		return new Response("{}", {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	};
	const client = createClient(
		createConfig({
			baseUrl: "https://api.test/api/v1",
			headers: { Authorization: "Bearer ft_test" },
			fetch,
		}),
	);
	const server = new McpServer({ name: "t", version: "0.0.0" });
	const creds = {
		apiUrl: "https://api.test",
		apiKey: "ft_test",
		customerSession: "sess_buyer",
	};
	registerB2bTools(server, client, creds);
	registerB2bWriteTools(server, client, creds);
	const tools = (
		server as unknown as {
			_registeredTools: Record<
				string,
				{
					handler: (args: unknown, extra: unknown) => Promise<unknown>;
					inputSchema?: { parse: (v: unknown) => unknown };
				}
			>;
		}
	)._registeredTools;
	return { calls, tools };
}

describe.each([
	{
		tool: "sales_transfer",
		args: { saleId: "sale_1", itemId: "item_2", email: "nueva@correo.co" },
		method: "POST",
		url: "https://api.test/api/v1/sales/sale_1/items/item_2/transfer",
		body: { email: "nueva@correo.co" },
	},
	{
		tool: "sales_recipient_update",
		args: { saleId: "sale_1", name: "José Peña", email: "jose@correo.co" },
		method: "PATCH",
		url: "https://api.test/api/v1/sales/sale_1/recipient",
		body: { name: "José Peña", email: "jose@correo.co" },
	},
	{
		tool: "tickets_checkin_undo",
		args: { code: "FT-ABC123" },
		method: "DELETE",
		url: "https://api.test/api/v1/tickets/FT-ABC123/checkin",
		body: undefined,
	},
	{
		tool: "staff_access_set",
		args: {
			id: "user_9",
			accessType: "validador",
			validatorEventIds: ["ev_1"],
			expiresAt: null,
			revision: "r".repeat(64),
		},
		method: "PUT",
		url: "https://api.test/api/v1/staff/user_9/access",
		// `id` is the path, never part of the full-replace body.
		body: {
			accessType: "validador",
			validatorEventIds: ["ev_1"],
			expiresAt: null,
			revision: "r".repeat(64),
		},
	},
	{
		tool: "staff_access_get",
		args: { id: "user_9" },
		method: "GET",
		url: "https://api.test/api/v1/staff/user_9/access",
		body: undefined,
	},
	{
		tool: "discounts_create",
		args: {
			code: "GIRA",
			type: "PERCENT",
			value: 10,
			eventIds: ["ev_1", "ev_2"],
			eventDateIds: ["d_1", "d_2"],
			ticketTypeIds: ["tt_1", "tt_2"],
			maxUsesPerCustomer: 1,
			untilEventStart: true,
		},
		method: "POST",
		url: "https://api.test/api/v1/discounts",
		body: {
			code: "GIRA",
			type: "PERCENT",
			value: 10,
			eventIds: ["ev_1", "ev_2"],
			eventDateIds: ["d_1", "d_2"],
			ticketTypeIds: ["tt_1", "tt_2"],
			maxUsesPerCustomer: 1,
			untilEventStart: true,
		},
	},
	{
		tool: "discounts_update",
		args: { id: "dc_1", maxUsesPerCustomer: null, untilEventStart: false },
		method: "PATCH",
		url: "https://api.test/api/v1/discounts/dc_1",
		// null (no cap) must reach the API, not be dropped.
		body: { maxUsesPerCustomer: null, untilEventStart: false },
	},
	{
		tool: "organization_profile_update",
		args: {
			contact: { address: "Calle 10 # 5-20" },
			social: { instagramUrl: "@boom", tiktokUrl: null },
		},
		method: "PATCH",
		url: "https://api.test/api/v1/organization/profile",
		body: {
			contact: { address: "Calle 10 # 5-20" },
			social: { instagramUrl: "@boom", tiktokUrl: null },
		},
	},
	{
		tool: "organization_profile_update",
		args: { contact: { address: null } },
		method: "PATCH",
		url: "https://api.test/api/v1/organization/profile",
		body: { contact: { address: null } },
	},
	{
		tool: "discounts_create",
		args: {
			code: "GIRA",
			type: "FIXED",
			value: 5000,
			maxUsesPerCustomer: null,
		},
		method: "POST",
		url: "https://api.test/api/v1/discounts",
		body: {
			code: "GIRA",
			type: "FIXED",
			value: 5000,
			maxUsesPerCustomer: null,
		},
	},
	{
		tool: "merch_orders_lookup",
		// The buyer session is the connection's credential, not an argument.
		args: { code: "M-7K3Q9ZTA" },
		method: "POST",
		url: "https://api.test/api/v1/merch/orders/lookup",
		// The buyer session travels in a header, never in the body.
		body: { code: "M-7K3Q9ZTA" },
		headers: { "X-Customer-Session": "sess_buyer" },
	},
	// Moderating a post never bans its author: even a stray `banAuthor: true`
	// from the model goes out as false. Banning is `content_members_ban`.
	{
		tool: "content_member_posts_reject",
		args: { id: "post_1", reason: "Spam", banAuthor: true },
		method: "POST",
		url: "https://api.test/api/v1/content/moderation/member-posts/post_1/reject",
		body: { reason: "Spam", banAuthor: false },
	},
	{
		tool: "content_member_posts_remove",
		args: { id: "post_2", banAuthor: true },
		method: "POST",
		url: "https://api.test/api/v1/content/moderation/member-posts/post_2/remove",
		body: { banAuthor: false },
	},
	// ── Contract 1.37–1.42: merch admin catalog, buyer address book ──────
	{
		tool: "merch_products_list",
		args: {},
		method: "GET",
		url: "https://api.test/api/v1/merch/products",
		body: undefined,
	},
	{
		tool: "merch_products_create",
		args: {
			name: "Camiseta Gira",
			maxPerOrder: 4,
			options: [{ name: "Talla", values: ["S", "M"] }],
			variants: [
				{ attributes: { Talla: "S" }, sku: "CAM-S", price: 80000, stock: 10 },
				{ attributes: { Talla: "M" }, sku: "CAM-M", price: 80000, stock: 0 },
			],
		},
		method: "POST",
		url: "https://api.test/api/v1/merch/products",
		body: {
			name: "Camiseta Gira",
			maxPerOrder: 4,
			options: [{ name: "Talla", values: ["S", "M"] }],
			variants: [
				{ attributes: { Talla: "S" }, sku: "CAM-S", price: 80000, stock: 10 },
				{ attributes: { Talla: "M" }, sku: "CAM-M", price: 80000, stock: 0 },
			],
		},
	},
	{
		tool: "merch_products_set_status",
		args: { id: "prod_1", status: "PUBLISHED" },
		method: "PATCH",
		url: "https://api.test/api/v1/merch/products/prod_1/status",
		// `id` is the path, never part of the body.
		body: { status: "PUBLISHED" },
	},
	{
		tool: "merch_products_set_images",
		args: { id: "prod_1", imageUrls: [] },
		method: "PUT",
		url: "https://api.test/api/v1/merch/products/prod_1/images",
		// `[]` is a full replace that clears every photo; it must reach the API.
		body: { imageUrls: [] },
	},
	// ── Contract 1.47–1.55 ───────────────────────────────────────────────
	{
		tool: "courtesy_requests_create",
		args: {
			fullName: "Ana Gómez",
			email: "ana@correo.co",
			companion: { fullName: "Luis Gómez" },
		},
		method: "POST",
		url: "https://api.test/api/v1/courtesy-requests",
		body: {
			fullName: "Ana Gómez",
			email: "ana@correo.co",
			companion: { fullName: "Luis Gómez" },
		},
	},
	{
		tool: "settlements_list",
		args: { kind: "MEMBERSHIP" },
		method: "GET",
		url: "https://api.test/api/v1/settlements?kind=MEMBERSHIP",
		body: undefined,
	},
	{
		// The own headless site, not the legacy page (`website_get`, /website).
		tool: "site_get",
		args: {},
		method: "GET",
		url: "https://api.test/api/v1/site",
		body: undefined,
	},
	{
		tool: "raffles_get",
		args: { slug: "gran-sorteo" },
		method: "GET",
		url: "https://api.test/api/v1/raffles/gran-sorteo",
		body: undefined,
	},
	{
		tool: "content_lives_update",
		args: { id: "live_1", replayEnabled: true },
		method: "PATCH",
		url: "https://api.test/api/v1/content/lives/live_1",
		body: { replayEnabled: true },
	},
	{
		tool: "customer_merch_orders",
		args: { cursor: "c_2" },
		method: "GET",
		url: "https://api.test/api/v1/customer/merch-orders?cursor=c_2",
		body: undefined,
		headers: { "X-Customer-Session": "sess_buyer" },
	},
])("$tool request", ({ tool, args, method, url, body, headers }) => {
	it(`sends ${method} to the resolved path with the expected body`, async () => {
		const { calls, tools } = setup();
		expect(tools[tool], `missing tool ${tool}`).toBeDefined();
		// As the SDK does: the handler only ever sees what the schema lets through.
		const schema = tools[tool].inputSchema;
		const parsed = schema ? schema.parse(args) : args;
		const result = (await tools[tool].handler(parsed, {})) as {
			isError?: boolean;
		};
		expect(result.isError).toBeUndefined();
		expect(calls).toHaveLength(1);
		const [call] = calls;
		expect(call.method).toBe(method);
		expect(call.url).toBe(url);
		expect(call.body).toEqual(body);
		expect(call.headers.get("Authorization")).toBe("Bearer ft_test");
		for (const [k, v] of Object.entries(headers ?? {}))
			expect(call.headers.get(k)).toBe(v);
		if (!headers) expect(call.headers.get("X-Customer-Session")).toBeNull();
	});
});

/**
 * The buyer layer (customer_*): the session comes from the connection, never
 * from the model. Boundary: the real buildServer and generated SDK, with a
 * fake global fetch.
 */
describe("customer_* carry the buyer session as a credential", () => {
	afterEach(() => vi.unstubAllGlobals());

	const build = (creds: Record<string, string>) => {
		const calls: Request[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: Request | string | URL, init?: RequestInit) => {
				calls.push(new Request(input, init));
				return new Response("{}", {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}),
		);
		const server = buildServer({ apiUrl: "https://api.test", ...creds });
		const tools = (
			server as unknown as {
				_registeredTools: Record<
					string,
					{
						handler: (args: unknown, extra: unknown) => Promise<unknown>;
						inputSchema?: { shape?: Record<string, unknown> };
					}
				>;
			}
		)._registeredTools;
		return { calls, tools };
	};

	it("no tool takes the session as an argument", () => {
		const { tools } = build({
			apiKey: "ft_test",
			customerSession: "sess_buyer",
		});
		for (const [name, t] of Object.entries(tools))
			expect(
				Object.keys(t.inputSchema?.shape ?? {}),
				`${name} exposes the buyer session to the model`,
			).not.toContain("customerSession");
	});

	it("sends X-Customer-Session from the credential and never the B2B key", async () => {
		const { calls, tools } = build({
			apiKey: "ft_test",
			customerSession: "sess_buyer",
		});
		await tools.customer_tickets.handler({}, {});
		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe("https://api.test/api/v1/customer/tickets");
		expect(calls[0].headers.get("X-Customer-Session")).toBe("sess_buyer");
		expect(calls[0].headers.get("Authorization")).toBeNull();
	});

	it("registers the layer only with a buyer session", () => {
		expect(build({ apiKey: "ft_test" }).tools.customer_me).toBeUndefined();
		expect(build({ customerSession: "s" }).tools.customer_me).toBeDefined();
		// merch_orders_lookup needs both credentials by contract.
		expect(
			build({ customerSession: "s" }).tools.merch_orders_lookup,
		).toBeUndefined();
		// customer_merch_orders too: enterprise key AND buyer session.
		expect(
			build({ customerSession: "s" }).tools.customer_merch_orders,
		).toBeUndefined();
		expect(
			build({ apiKey: "ft_test" }).tools.customer_merch_orders,
		).toBeUndefined();
		expect(
			build({ apiKey: "ft_test", customerSession: "s" }).tools
				.customer_merch_orders,
		).toBeDefined();
	});

	it("customer_merch_orders sends the enterprise key AND the buyer session", async () => {
		const { calls, tools } = build({
			apiKey: "ft_test",
			customerSession: "sess_buyer",
		});
		await tools.customer_merch_orders.handler({ cursor: "c_2" }, {});
		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe(
			"https://api.test/api/v1/customer/merch-orders?cursor=c_2",
		);
		expect(calls[0].headers.get("Authorization")).toBe("Bearer ft_test");
		expect(calls[0].headers.get("X-Customer-Session")).toBe("sess_buyer");
	});

	it.each([
		{
			tool: "customer_addresses_list",
			args: {},
			method: "GET",
			url: "https://api.test/api/v1/customer/addresses",
			body: undefined,
		},
		{
			tool: "customer_addresses_create",
			args: {
				recipientName: "María Muñoz",
				departmentCode: "11",
				cityCode: "11001",
				address: "Calle 80 # 12-34",
				isDefault: true,
			},
			method: "POST",
			url: "https://api.test/api/v1/customer/addresses",
			body: {
				recipientName: "María Muñoz",
				departmentCode: "11",
				cityCode: "11001",
				address: "Calle 80 # 12-34",
				isDefault: true,
			},
		},
		{
			tool: "customer_addresses_update",
			args: { id: "addr_1", cityCode: "05001" },
			method: "PATCH",
			url: "https://api.test/api/v1/customer/addresses/addr_1",
			body: { cityCode: "05001" },
		},
		{
			tool: "customer_addresses_delete",
			args: { id: "addr_1" },
			method: "DELETE",
			url: "https://api.test/api/v1/customer/addresses/addr_1",
			body: undefined,
		},
	])(
		"$tool: buyer layer, session header only",
		async ({ tool, args, method, url, body }) => {
			const { calls, tools } = build({
				apiKey: "ft_test",
				customerSession: "sess_buyer",
			});
			expect(tools[tool], `missing tool ${tool}`).toBeDefined();
			await tools[tool].handler(args, {});
			expect(calls).toHaveLength(1);
			expect(calls[0].method).toBe(method);
			expect(calls[0].url).toBe(url);
			const text = await calls[0].text();
			expect(text ? JSON.parse(text) : undefined).toEqual(body);
			expect(calls[0].headers.get("X-Customer-Session")).toBe("sess_buyer");
			expect(calls[0].headers.get("Authorization")).toBeNull();
		},
	);

	// ── Contract 1.47–1.55: buyer community, live chat, newsletter ─────────
	it("registers the buyer community only with the enterprise key AND the session", () => {
		const both = build({ apiKey: "ft_test", customerSession: "s" }).tools;
		for (const name of [
			"customer_community_feed",
			"customer_community_comments_create",
			"customer_live_chat_send",
		]) {
			expect(both[name], name).toBeDefined();
			expect(build({ customerSession: "s" }).tools[name]).toBeUndefined();
			expect(build({ apiKey: "ft_test" }).tools[name]).toBeUndefined();
		}
		// The read-only connection keeps the community reads, drops its writes.
		const ro = build({
			apiKey: "ft_test",
			customerSession: "s",
			readOnly: "1",
		}).tools;
		expect(ro.customer_community_feed).toBeDefined();
		expect(ro.customer_community_comments_create).toBeUndefined();
	});

	it.each([
		{
			tool: "customer_community_feed",
			args: { channel: "bogota", limit: 10 },
			method: "GET",
			url: "https://api.test/api/v1/customer/community/feed?channel=bogota&limit=10",
			body: undefined,
		},
		{
			tool: "customer_community_comments",
			args: { id: "post_1", cursor: "c_1" },
			method: "GET",
			url: "https://api.test/api/v1/customer/community/posts/post_1/comments?cursor=c_1",
			body: undefined,
		},
		{
			tool: "customer_community_comments_create",
			args: { id: "post_1", body: "¡Qué show!", parentId: "cmt_1" },
			method: "POST",
			url: "https://api.test/api/v1/customer/community/posts/post_1/comments",
			// `id` is the path, never part of the body.
			body: { body: "¡Qué show!", parentId: "cmt_1" },
		},
		{
			tool: "customer_community_unreact",
			args: { id: "post_1" },
			method: "DELETE",
			url: "https://api.test/api/v1/customer/community/posts/post_1/reactions",
			body: undefined,
		},
		{
			tool: "customer_community_comments_report",
			args: { id: "cmt_9", reason: "SPAM" },
			method: "POST",
			url: "https://api.test/api/v1/customer/community/comments/cmt_9/report",
			body: { reason: "SPAM" },
		},
		{
			tool: "customer_community_rsvp_cancel",
			args: { id: "meet_1" },
			method: "DELETE",
			url: "https://api.test/api/v1/customer/community/meetups/meet_1/rsvp",
			body: undefined,
		},
		{
			tool: "customer_live_chat",
			args: { id: "live_1", limit: 50 },
			method: "GET",
			url: "https://api.test/api/v1/customer/lives/live_1/chat?limit=50",
			body: undefined,
		},
	])(
		"$tool: enterprise key AND buyer session",
		async ({ tool, args, method, url, body }) => {
			const { calls, tools } = build({
				apiKey: "ft_test",
				customerSession: "sess_buyer",
			});
			expect(tools[tool], `missing tool ${tool}`).toBeDefined();
			await tools[tool].handler(args, {});
			expect(calls).toHaveLength(1);
			expect(calls[0].method).toBe(method);
			expect(calls[0].url).toBe(url);
			const text = await calls[0].text();
			expect(text ? JSON.parse(text) : undefined).toEqual(body);
			expect(calls[0].headers.get("Authorization")).toBe("Bearer ft_test");
			expect(calls[0].headers.get("X-Customer-Session")).toBe("sess_buyer");
		},
	);

	it("customer_live_chat_send always sends an Idempotency-Key, and reuses the one given", async () => {
		const { calls, tools } = build({
			apiKey: "ft_test",
			customerSession: "sess_buyer",
		});
		await tools.customer_live_chat_send.handler(
			{ id: "live_1", text: "hola" },
			{},
		);
		await tools.customer_live_chat_send.handler(
			{ id: "live_1", text: "hola", idempotencyKey: "k-1" },
			{},
		);
		expect(calls[0].url).toBe(
			"https://api.test/api/v1/customer/lives/live_1/chat/messages",
		);
		expect(JSON.parse(await calls[0].text())).toEqual({ text: "hola" });
		expect(calls[0].headers.get("Idempotency-Key")).toBeTruthy();
		expect(calls[1].headers.get("Idempotency-Key")).toBe("k-1");
	});

	it.each([
		{ tool: "customer_newsletter", method: "GET" },
		{ tool: "customer_newsletter_unsubscribe", method: "DELETE" },
	])(
		"$tool: buyer layer, workspace in the query, no B2B key",
		async ({ tool, method }) => {
			const { calls, tools } = build({
				apiKey: "ft_test",
				customerSession: "sess_buyer",
			});
			await tools[tool].handler({ workspaceId: "org_1" }, {});
			expect(calls[0].method).toBe(method);
			expect(calls[0].url).toBe(
				"https://api.test/api/v1/customer/newsletter?workspaceId=org_1",
			);
			expect(calls[0].headers.get("X-Customer-Session")).toBe("sess_buyer");
			expect(calls[0].headers.get("Authorization")).toBeNull();
		},
	);

	it("customer_addresses_update sends null to clear a field and omits the undefined ones", async () => {
		const { calls, tools } = build({ customerSession: "sess_buyer" });
		await tools.customer_addresses_update.handler(
			{ id: "addr_1", label: null, phone: undefined, addressExtra: null },
			{},
		);
		const body = JSON.parse(await calls[0].text()) as Record<string, unknown>;
		// `null` clears it on the server; a missing key leaves it untouched.
		expect(body).toStrictEqual({ label: null, addressExtra: null });
		expect("phone" in body).toBe(false);
		expect("recipientName" in body).toBe(false);
	});
});

/**
 * Input limits as the agent sees them: the zod schema the SDK registered,
 * parsed the same way the server parses a `tools/call`.
 */
function schemaOf(tool: string) {
	const { tools } = setup();
	const schema = (
		tools[tool] as unknown as {
			inputSchema: { safeParse: (v: unknown) => { success: boolean } };
		}
	).inputSchema;
	return (v: unknown) => schema.safeParse(v).success;
}

const ticketTypeBase = {
	eventDateId: "date_1",
	name: "General",
	price: 50000,
	capacity: 100,
	maxPerOrder: 10,
	isVisible: true,
	organizerAbsorbsFee: false,
};

describe.each([
	{ tool: "ticket_types_create", base: ticketTypeBase },
	{ tool: "ticket_types_update", base: { id: "tt_1" } },
])(
	"$tool limits (contract TicketType*: price 0..9999999999, name 1..100)",
	({ tool, base }) => {
		const ok = schemaOf(tool);
		it("accepts a free ticket (price 0) and the max price", () => {
			expect(ok({ ...base, price: 0 })).toBe(true);
			expect(ok({ ...base, price: 9_999_999_999 })).toBe(true);
		});
		it("rejects a price above 9999999999 and a negative price", () => {
			expect(ok({ ...base, price: 10_000_000_000 })).toBe(false);
			expect(ok({ ...base, price: -1 })).toBe(false);
		});
		it("accepts a 100-char name and rejects empty or 101 chars", () => {
			expect(ok({ ...base, name: "Á".repeat(100) })).toBe(true);
			expect(ok({ ...base, name: "" })).toBe(false);
			expect(ok({ ...base, name: "a".repeat(101) })).toBe(false);
		});
	},
);

describe("merch_products_create variant price", () => {
	const ok = schemaOf("merch_products_create");
	const product = (variant: Record<string, unknown>) => ({
		name: "Gorra",
		maxPerOrder: 2,
		variants: [{ sku: "GOR-1", stock: 5, price: 45000, ...variant }],
	});
	it("accepts an integer COP price up to 100,000,000", () => {
		expect(ok(product({ price: 1 }))).toBe(true);
		expect(ok(product({ price: 100_000_000 }))).toBe(true);
	});
	it("rejects negative, zero and above-range prices before the API 400s", () => {
		expect(ok(product({ price: -45000 }))).toBe(false);
		expect(ok(product({ price: 0 }))).toBe(false);
		expect(ok(product({ price: 100_000_001 }))).toBe(false);
	});
	it("rejects a negative strikethrough price", () => {
		expect(ok(product({ compareAtPrice: -1 }))).toBe(false);
		expect(ok(product({ compareAtPrice: null }))).toBe(true);
	});
});

describe("contract 1.93-1.99 inputs", () => {
	it("staff_update_role rejects the platform roles", () => {
		const ok = schemaOf("staff_update_role");
		expect(ok({ id: "u", role: "MERCH_MANAGER" })).toBe(true);
		expect(ok({ id: "u", role: "SUPER_ADMIN" })).toBe(false);
		expect(ok({ id: "u", role: "MINCULTURA" })).toBe(false);
	});
	it("organization_profile_update takes handles, URLs and null, not empty text", () => {
		const ok = schemaOf("organization_profile_update");
		for (const [network, value] of [
			["instagramUrl", "@boom"],
			["facebookUrl", "boom"],
			["twitterUrl", "@boom"],
			["youtubeUrl", "@boom"],
			["tiktokUrl", "boom"],
			// Spotify has no handles: a bare value is the 22-character artist id.
			["spotifyUrl", "4Z8W4fKeB5YxbusRsdQVPb"],
		])
			for (const v of [value, "https://example.com/boom", null])
				expect(ok({ social: { [network as string]: v } }), network).toBe(true);
		expect(ok({ social: { instagramUrl: "" } })).toBe(false);
		expect(ok({ contact: { address: "a".repeat(201) } })).toBe(false);
	});
	it("discounts_create limits: 40-char code, 200 ids, positive cap", () => {
		const ok = schemaOf("discounts_create");
		const base = { code: "GIRA", type: "PERCENT", value: 10 };
		expect(ok({ ...base, eventIds: ["ev_1"] })).toBe(true);
		expect(ok({ ...base, code: "a".repeat(41) })).toBe(false);
		expect(ok({ ...base, eventIds: Array(201).fill("ev") })).toBe(false);
		expect(ok({ ...base, maxUsesPerCustomer: 0 })).toBe(false);
		expect(ok({ ...base, maxUses: 0 })).toBe(false);
		expect(schemaOf("discounts_update")({ id: "d", maxUses: 0 })).toBe(false);
	});
	it("staff_access_set: revision is optional", () => {
		const ok = schemaOf("staff_access_set");
		expect(ok({ id: "u", accessType: "admin" })).toBe(true);
		expect(ok({ id: "u", accessType: "admin", revision: "" })).toBe(false);
	});
});
