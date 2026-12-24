import type { Client } from "@hey-api/client-fetch";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { run } from "../api";
import {
	getEvents,
	getEventsSlug,
	getEventsSlugAvailability,
	getOrdersId,
	postOrders,
	postTicketsCodeResend,
} from "../public-client/sdk.gen";
import { read, write } from "../tool-meta";
import { uiTool } from "../ui";

/**
 * Public B2C tools (/api/public) — no credentials. A buyer agent consumes
 * them: it discovers events, checks stock and resends its own ticket.
 * They are always registered (they do not depend on FT_API_KEY). The agent
 * never touches payment data: the human closes checkout at Mercado Pago.
 */
export function registerPublicTools(server: McpServer, client: Client): void {
	uiTool(
		server,
		"public_events_list",
		"Public catalogue of published events (GET /public/events). B2C discovery, no login.",
		{
			q: z.string().optional().describe("Search by name/description"),
			city: z.string().optional().describe("Filter by venue city"),
			from: z
				.string()
				.optional()
				.describe("Dates from (ISO 8601; no offset = Bogotá time)"),
			to: z
				.string()
				.optional()
				.describe("Dates until (ISO 8601; a bare date includes the whole day)"),
			page: z.number().int().min(1).optional().describe("Page (default 1)"),
			pageSize: z
				.number()
				.int()
				.min(1)
				.max(50)
				.optional()
				.describe("Page size (default 20, max 50)"),
			sort: z.enum(["date_asc", "price_asc", "price_desc"]).optional(),
		},
		async (q) => run(getEvents({ query: q, client })),
	);
	server.tool(
		"public_events_get",
		"Public detail of one event by slug (GET /public/events/{slug}).",
		{ slug: z.string().describe("Event slug") },
		read("public_events_get"),
		async ({ slug }) => run(getEventsSlug({ path: { slug }, client })),
	);
	server.tool(
		"public_events_availability",
		"Live stock per date and ticket type (GET /public/events/{slug}/availability). Check it before building an order.",
		{ slug: z.string().describe("Event slug") },
		read("public_events_availability"),
		async ({ slug }) =>
			run(getEventsSlugAvailability({ path: { slug }, client })),
	);
	server.tool(
		"public_orders_create",
		"Creates a B2C order and returns the Mercado Pago payment link (POST /public/orders). " +
			"The agent NEVER processes the payment: it hands the `checkoutUrl` to the buyer to pay. " +
			"General admission only (not seated, not members-only) from a single organizer. " +
			"Check stock with public_events_availability first.",
		{
			buyerEmail: z.string().email().describe("Buyer email (receives the QR)"),
			buyerName: z.string().min(1).describe("Buyer name"),
			buyerPhone: z.string().optional(),
			items: z
				.array(
					z.object({
						ticketTypeId: z.string(),
						quantity: z.number().int().positive().max(50),
					}),
				)
				.min(1)
				.describe("Ticket types and quantities"),
		},
		// Opens an order and a Mercado Pago preference: reaches outside FreeTicket.
		write("public_orders_create", { destructive: false, openWorld: true }),
		async (body) => run(postOrders({ body, client })),
	);
	server.tool(
		"public_orders_get",
		"Status of a B2C order — pending | paid | expired | cancelled — plus the tickets once paid (GET /public/orders/{id}). " +
			"`ticketCode` is always null here: the QR reaches the buyer by email and in their FreeTicket account. `voidedAt` set = the organizer voided that ticket.",
		{
			id: z.string().describe("Order id (returned by public_orders_create)"),
		},
		read("public_orders_get"),
		async ({ id }) => run(getOrdersId({ path: { id }, client })),
	);
	server.tool(
		"public_tickets_resend",
		"Resends a ticket QR and email to the buyer address (POST /public/tickets/{code}/resend). At most 1 per minute and 5 per hour per order; the email always goes to the original address of the purchase.",
		{
			code: z.string().describe("Ticket code"),
			email: z
				.string()
				.email()
				.optional()
				.describe("Optional: must match the buyer email"),
		},
		// A write: it sends an email. Without hints it was announced as a read.
		write("public_tickets_resend", { destructive: false, openWorld: true }),
		async ({ code, email }) =>
			run(
				postTicketsCodeResend({
					path: { code },
					body: email ? { email } : {},
					client,
				}),
			),
	);
}
