import type { Client } from "@hey-api/client-fetch";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
	deleteAutomationsFlowsId,
	deleteAutomationsFlowsIdStepsStepId,
	deleteAutomationsTemplatesId,
	getAutomationsFlows,
	getAutomationsFlowsId,
	getAutomationsFlowsIdResults,
	getAutomationsFlowsIdSimulation,
	getAutomationsOptions,
	getAutomationsResults,
	getAutomationsSettings,
	getAutomationsTemplates,
	getAutomationsTemplatesId,
	getAutomationsTriggers,
	patchAutomationsFlowsId,
	patchAutomationsFlowsIdStepsStepId,
	patchAutomationsSettings,
	patchAutomationsTemplatesId,
	postAutomationsFlows,
	postAutomationsFlowsIdActivate,
	postAutomationsFlowsIdDuplicate,
	postAutomationsFlowsIdMove,
	postAutomationsFlowsIdPause,
	postAutomationsFlowsIdSteps,
	postAutomationsTemplates,
	putAutomationsFlowsIdArchived,
	putAutomationsFlowsIdStepsStepIdEnabled,
	putAutomationsPause,
	putAutomationsTemplatesIdArchived,
} from "../admin-client/sdk.gen";
import { run } from "../api";
import { read, write } from "../tool-meta";
import { uiTool } from "../ui";

/**
 * `confirm` is the person's yes, so the server never fills it in: no default,
 * and nothing here adds it. It is optional even where the contract requires
 * it, because a required `true` would push the model to send it just to pass
 * validation; left out, the API answers 422 CONFIRMATION_REQUIRED and nothing
 * changes.
 */
const ONLY_AFTER_YES =
	"Send true only after the person said yes to this exact action. Never add " +
	"it on your own; if it is missing, nothing changes (CONFIRMATION_REQUIRED).";
const confirmAlways = z.literal(true).optional().describe(ONLY_AFTER_YES);
const confirmIfActive = z
	.boolean()
	.optional()
	.describe(`Needed only in the case the tool describes. ${ONLY_AFTER_YES}`);
/** The contract types it as required; see `confirmAlways` for why it may be absent. */
const asConfirmed = (confirm: true | undefined) => ({
	confirm: confirm as true,
});

const ASK_FIRST =
	" ⚠️ Always needs `confirm`: tell the person what will happen and wait for their yes.";
const ASK_IF_ACTIVE =
	" ⚠️ If the flow is ACTIVE this changes what customers receive and needs " +
	"`confirm`: tell the person, with the text that will go out, and wait for " +
	"their yes.";
const VERSIONED =
	" Partial edit: send only what changes, plus the `updatedAt` you last read " +
	"(409 STALE_VERSION if someone changed it since).";
const NOT_PEOPLE =
	"counts workspaces or accounts, not people: one workspace can have several recipients";

const flowId = z.string().describe("Flow id");
const stepId = z
	.string()
	.describe("Step id, from `admin_automations_flows_get`");
const templateId = z.string().describe("Email template id");
const archivedFilter = z
	.boolean()
	.optional()
	.describe("true = only the archived ones. Default false");
const resultDays = z
	.enum(["7", "30", "90", "all"])
	.optional()
	.describe("Those who entered in the last N days. Default 30");
const updatedAt = z
	.string()
	.datetime()
	.describe("`updatedAt` exactly as you last read it");
const triggerDays = z
	.number()
	.int()
	.min(0)
	.max(90)
	.optional()
	.describe(
		"Days of the trigger, 0-90 and at least its `minDays`. This is when " +
			"someone ENTERS the flow, not when a step goes out",
	);
const maxAgeDays = z
	.number()
	.int()
	.min(1)
	.max(3650)
	.nullish()
	.describe(
		"Only what happened at most N days ago; must be greater than `days`. " +
			"Achievements REQUIRE it, up to the trigger's `maxAgeLimit`. null = no " +
			"limit (the oldest enter too); achievements reject null",
	);

const dayOffset = z
	.number()
	.int()
	.min(0)
	.max(90)
	.describe(
		"Day, 0-90, counted from when they entered the flow. One step per day and channel",
	);
const hourOffset = z
	.number()
	.int()
	.min(0)
	.max(23)
	.optional()
	.describe(
		"Hours after that day is reached, 0-23 (not a time of day). Default 0. " +
			"A WhatsApp 2 hours after an email that has 0 = same `dayOffset`, `hourOffset` 2",
	);
const stepTemplate = {
	emailTemplateId: z
		.string()
		.min(1)
		.nullish()
		.describe("EMAIL steps: id from `admin_automations_templates`"),
	whatsappTemplate: z
		.string()
		.min(1)
		.max(120)
		.nullish()
		.describe("WHATSAPP steps: a name from `admin_automations_options`"),
	ctaTarget: z
		.string()
		.nullish()
		.describe(
			"WHATSAPP steps: where the button goes, from `ctaTargets` in `admin_automations_options`",
		),
};

const templateCopy = {
	name: z.string().min(1).max(120).describe("Internal name"),
	subject: z.string().min(1).max(150),
	preheader: z.string().max(200).describe("Preview text; may be empty"),
	title: z.string().min(1).max(120).describe("Heading inside the email"),
	body: z
		.string()
		.min(1)
		.max(3000)
		.describe(
			"Variables are written `{{variable}}`: `copyVariables` in `admin_automations_options`",
		),
	ctaLabel: z.string().min(1).max(60).describe("Button text"),
	ctaTarget: z
		.string()
		.describe(
			"Where the button goes: `ctaTargets` in `admin_automations_options`",
		),
};
const ONLY_OUR_URLS =
	" A text with a URL outside FreeTicket is rejected (422).";

/**
 * Master automations (/api/admin/automations, contract 1.13): the flows of
 * emails and WhatsApp messages FreeTicket sends to its own customers. Unlike
 * the CRM, the writes are exposed, turning a flow on included: what protects
 * the customers is the API (`confirm`, and the figures the person saw checked
 * against a fresh simulation) plus the descriptions below.
 *
 * Annotations: destructive = the contract marks it `x-ft-destructive`;
 * open world = it can change what a customer receives (all of those but the
 * three deletes).
 */
export function registerAdminAutomationTools(
	server: McpServer,
	client: Client,
): void {
	// ── Flows ────────────────────────────────────────────────────────────────
	uiTool(
		server,
		"admin_automations_triggers",
		"What can start an automation flow (GET /api/admin/automations/triggers): " +
			"`inactivity` (did not do X in N days), `achievement` (just did X: " +
			"created the workspace, first sale, activated a plan) and `upgrade` " +
			"(reached a plan limit). Read it before creating a flow: it carries " +
			"`key`, `minDays`, `defaultDays`, `maxAgeLimit` and the " +
			"`audienceFilters` each one accepts.",
		{},
		async () => run(getAutomationsTriggers({ client })),
	);
	server.tool(
		"admin_automations_options",
		"What steps, templates and audiences are built from " +
			"(GET /api/admin/automations/options): button targets, usable WhatsApp " +
			"templates, workspace types, trigger variants, plans, promo codes, copy " +
			"variables and limits.",
		read("admin_automations_options"),
		async () => run(getAutomationsOptions({ client })),
	);
	uiTool(
		server,
		"admin_automations_flows",
		"Lists the automation flows in priority order, with their status and " +
			"steps (GET /api/admin/automations/flows). Only ACTIVE ones send.",
		{ archived: archivedFilter },
		async (q) => run(getAutomationsFlows({ query: q, client })),
	);
	server.tool(
		"admin_automations_flows_get",
		"A flow with its steps and `problems`, what is missing to turn it on " +
			"(empty = ready) (GET /api/admin/automations/flows/{id}).",
		{ id: flowId },
		read("admin_automations_flows_get"),
		async ({ id }) => run(getAutomationsFlowsId({ path: { id }, client })),
	);
	server.tool(
		"admin_automations_flows_create",
		"Creates a flow as a draft: it sends nothing until it is turned on " +
			"(POST /api/admin/automations/flows). Next: audience with " +
			"`admin_automations_flows_update`, then `admin_automations_steps_add`.",
		{
			name: z.string().min(1).max(120),
			triggerType: z
				.string()
				.describe("`key` from `admin_automations_triggers`"),
			days: triggerDays,
			maxAgeDays,
		},
		write("admin_automations_flows_create", { destructive: false }),
		async (body) => run(postAutomationsFlows({ body, client })),
	);
	server.tool(
		"admin_automations_flows_update",
		"Edits a flow's name, start, audience, priority or re-entry wait " +
			`(PATCH /api/admin/automations/flows/{id}).${VERSIONED} While ACTIVE, ` +
			"the start, audience and `cooldownDays` cannot change (409: pause it " +
			"first), and changing `priority` needs `confirm`: tell the person and " +
			"wait for their yes.",
		{
			id: flowId,
			name: z.string().min(1).max(120).optional(),
			description: z.string().max(500).nullish().describe("null clears it"),
			triggerType: z
				.string()
				.optional()
				.describe("Cannot change once someone has entered the flow"),
			days: triggerDays,
			maxAgeDays,
			audience: z
				.object({
					orgTypes: z
						.array(z.enum(["ORGANIZER", "VENUE", "ARTIST"]))
						.max(3)
						.optional(),
					planSlugs: z.array(z.string().min(1).max(40)).max(10).optional(),
					promoCodes: z.array(z.string().min(1).max(40)).max(50).optional(),
				})
				.strict()
				.optional()
				.describe(
					"Replaces the WHOLE audience: a filter you leave out stops " +
						"filtering. Only the trigger's `audienceFilters`; any other is a 422",
				),
			priority: z
				.number()
				.int()
				.min(1)
				.max(1000)
				.optional()
				.describe("The lowest goes first"),
			cooldownDays: z
				.number()
				.int()
				.min(0)
				.max(365)
				.optional()
				.describe("Days before the same one can enter again"),
			updatedAt,
			confirm: confirmIfActive,
		},
		write("admin_automations_flows_update", {
			destructive: true,
			openWorld: true,
		}),
		async ({ id, ...body }) =>
			run(patchAutomationsFlowsId({ path: { id }, body, client })),
	);
	server.tool(
		"admin_automations_flows_duplicate",
		"Copies a flow with its steps, as a draft that sends nothing " +
			"(POST /api/admin/automations/flows/{id}/duplicate).",
		{ id: flowId },
		write("admin_automations_flows_duplicate", { destructive: false }),
		async ({ id }) =>
			run(postAutomationsFlowsIdDuplicate({ path: { id }, client })),
	);
	server.tool(
		"admin_automations_flows_move",
		"Moves a flow one place up or down in the priority order " +
			"(POST /api/admin/automations/flows/{id}/move). ⚠️ If that changes the " +
			"order between two ACTIVE flows (or breaks a tie between them) it needs " +
			"`confirm`: tell the person " +
			"which one will go first and wait for their yes.",
		{ id: flowId, direction: z.enum(["up", "down"]), confirm: confirmIfActive },
		write("admin_automations_flows_move", {
			destructive: true,
			openWorld: true,
		}),
		async ({ id, ...body }) =>
			run(postAutomationsFlowsIdMove({ path: { id }, body, client })),
	);
	server.tool(
		"admin_automations_flows_set_archived",
		"Archives or restores a flow (PUT /api/admin/automations/flows/{id}/archived). " +
			"Archiving stops it: nothing else goes out. Restoring leaves it paused " +
			"or as a draft, never on.",
		{ id: flowId, archived: z.boolean() },
		write("admin_automations_flows_set_archived", {
			destructive: false,
			idempotent: true,
		}),
		async ({ id, ...body }) =>
			run(putAutomationsFlowsIdArchived({ path: { id }, body, client })),
	);
	server.tool(
		"admin_automations_flows_delete",
		"Deletes for good a flow nobody has entered " +
			"(DELETE /api/admin/automations/flows/{id}). 409 if it is ACTIVE or has " +
			`history: archive it instead.${ASK_FIRST}`,
		{ id: flowId, confirm: confirmAlways },
		write("admin_automations_flows_delete", { destructive: true }),
		async ({ id, confirm }) =>
			run(
				deleteAutomationsFlowsId({
					path: { id },
					body: asConfirmed(confirm),
					client,
				}),
			),
	);
	server.tool(
		"admin_automations_flows_simulate",
		"How many would enter the flow today, without enrolling anyone " +
			"(GET /api/admin/automations/flows/{id}/simulation). Mandatory before " +
			"turning it on. `count` = would enter today (`capped: true` = more than " +
			"200, no exact figure); `inside` = already in: if the flow is paused, " +
			`their messages resume. Each ${NOT_PEOPLE}. \`sending\` = caps per ` +
			"person, quiet hours and reply-to; `noMaxAge` = the oldest enter too; " +
			"`globallyPaused` = nothing goes out until that pause is lifted; " +
			"`version` = what turning it on asks for.",
		{ id: flowId },
		read("admin_automations_flows_simulate"),
		async ({ id }) =>
			run(getAutomationsFlowsIdSimulation({ path: { id }, client })),
	);
	server.tool(
		"admin_automations_flows_activate",
		"⚠️ Turns a flow on: it sends REAL emails and WhatsApp messages to " +
			"customers (POST /api/admin/automations/flows/{id}/activate). In this " +
			"order, without skipping any: 1) run `admin_automations_flows_simulate`; " +
			"2) show the person how many would enter (`count`, `capped`), how many " +
			"are already inside (`inside`), the caps and quiet hours (`sending`) and " +
			"what will go out: each step's day and hour with its email text " +
			"(`admin_automations_flows_get`, `admin_automations_templates_get`) or " +
			"WhatsApp template name; 3) ask whether to turn it on and WAIT for their " +
			"yes; 4) only then call this with `confirm: true` and the values of that " +
			"same simulation. Being asked to turn it on is not that yes: they have " +
			"not seen the figures yet. On 409 COUNT_CHANGED or STALE_VERSION it " +
			"stays off: go back to step 1, never retry with the numbers of the error.",
		{
			id: flowId,
			expectedCount: z
				.number()
				.int()
				.min(0)
				.max(200)
				.describe(
					`\`count\` of the simulation the person saw. Never a guess. It ${NOT_PEOPLE}`,
				),
			expectedInside: z
				.number()
				.int()
				.min(0)
				.describe("`inside` of that same simulation"),
			version: z
				.string()
				.min(1)
				.max(128)
				.describe("`version` of that same simulation, unchanged"),
			expectedCapped: z
				.boolean()
				.optional()
				.describe(
					"true only if the simulation said `capped: true` and the person accepted that more than 200 enter",
				),
			confirm: confirmAlways,
		},
		write("admin_automations_flows_activate", {
			destructive: true,
			openWorld: true,
		}),
		async ({ id, confirm, ...body }) =>
			run(
				postAutomationsFlowsIdActivate({
					path: { id },
					body: { ...body, ...asConfirmed(confirm) },
					client,
				}),
			),
	);
	server.tool(
		"admin_automations_flows_pause",
		"Pauses a flow right away (POST /api/admin/automations/flows/{id}/pause): " +
			"nobody enters, nothing goes out, and those inside wait. No confirmation " +
			"needed: when asked to stop it, do it.",
		{ id: flowId },
		write("admin_automations_flows_pause", {
			destructive: false,
			idempotent: true,
		}),
		async ({ id }) =>
			run(postAutomationsFlowsIdPause({ path: { id }, client })),
	);

	// ── Steps ────────────────────────────────────────────────────────────────
	server.tool(
		"admin_automations_steps_add",
		"Adds an email or a WhatsApp to a flow " +
			"(POST /api/admin/automations/flows/{id}/steps). One step per day and " +
			"channel: two emails cannot share a day, an email and a WhatsApp can. Up " +
			`to 8 enabled steps.${ASK_IF_ACTIVE}`,
		{
			id: flowId,
			channel: z.enum(["EMAIL", "WHATSAPP"]).describe("Cannot change later"),
			dayOffset,
			hourOffset,
			...stepTemplate,
			confirm: confirmIfActive,
		},
		write("admin_automations_steps_add", {
			destructive: true,
			openWorld: true,
		}),
		async ({ id, ...body }) =>
			run(postAutomationsFlowsIdSteps({ path: { id }, body, client })),
	);
	server.tool(
		"admin_automations_steps_update",
		"Changes a step's day, hour or templates; what you leave out stays " +
			"(PATCH /api/admin/automations/flows/{id}/steps/{stepId}). Tell the " +
			"person the `message` it returns: it says if some already passed that " +
			`day.${ASK_IF_ACTIVE}`,
		{
			id: flowId,
			stepId,
			dayOffset: dayOffset.optional(),
			hourOffset,
			templates: z
				.array(
					z
						.object({
							orgScope: z
								.enum(["ALL", "ORGANIZER", "VENUE", "ARTIST"])
								.optional()
								.describe("Workspace type. Default ALL"),
							variant: z
								.string()
								.max(40)
								.optional()
								.describe("Case of the trigger. Default: the base one"),
							...stepTemplate,
						})
						.strict(),
				)
				.min(1)
				.max(12)
				.optional()
				.describe("Replaces ALL the step's templates"),
			confirm: confirmIfActive,
		},
		write("admin_automations_steps_update", {
			destructive: true,
			openWorld: true,
		}),
		async ({ id, stepId, ...body }) =>
			run(
				patchAutomationsFlowsIdStepsStepId({
					path: { id, stepId },
					body,
					client,
				}),
			),
	);
	server.tool(
		"admin_automations_steps_set_enabled",
		"Turns a step on or off " +
			`(PUT /api/admin/automations/flows/{id}/steps/{stepId}/enabled).${ASK_IF_ACTIVE}`,
		{
			id: flowId,
			stepId,
			enabled: z.boolean(),
			confirm: confirmIfActive,
		},
		write("admin_automations_steps_set_enabled", {
			destructive: true,
			idempotent: true,
			openWorld: true,
		}),
		async ({ id, stepId, ...body }) =>
			run(
				putAutomationsFlowsIdStepsStepIdEnabled({
					path: { id, stepId },
					body,
					client,
				}),
			),
	);
	server.tool(
		"admin_automations_steps_delete",
		"Deletes for good a step that never sent anything " +
			"(DELETE /api/admin/automations/flows/{id}/steps/{stepId}). 409 " +
			`STEP_HAS_MESSAGES if it did: turn it off instead.${ASK_FIRST}`,
		{ id: flowId, stepId, confirm: confirmAlways },
		write("admin_automations_steps_delete", { destructive: true }),
		async ({ id, stepId, confirm }) =>
			run(
				deleteAutomationsFlowsIdStepsStepId({
					path: { id, stepId },
					body: asConfirmed(confirm),
					client,
				}),
			),
	);

	// ── Email templates ──────────────────────────────────────────────────────
	uiTool(
		server,
		"admin_automations_templates",
		"Lists the automation email templates and the flows that use each " +
			"(GET /api/admin/automations/templates).",
		{ archived: archivedFilter },
		async (q) => run(getAutomationsTemplates({ query: q, client })),
	);
	server.tool(
		"admin_automations_templates_get",
		"Full text of an email template (GET /api/admin/automations/templates/{id}).",
		{ id: templateId },
		read("admin_automations_templates_get"),
		async ({ id }) => run(getAutomationsTemplatesId({ path: { id }, client })),
	);
	server.tool(
		"admin_automations_templates_create",
		"Creates an email template; it goes out only when a step of an ACTIVE " +
			`flow uses it (POST /api/admin/automations/templates).${ONLY_OUR_URLS}`,
		templateCopy,
		write("admin_automations_templates_create", { destructive: false }),
		async (body) => run(postAutomationsTemplates({ body, client })),
	);
	server.tool(
		"admin_automations_templates_update",
		"Edits an email template " +
			`(PATCH /api/admin/automations/templates/{id}).${VERSIONED}${ONLY_OUR_URLS}` +
			" ⚠️ If an ACTIVE flow uses it, the new text goes out from the next send " +
			"and it needs `confirm`: show the person the full text and wait for " +
			"their yes.",
		{
			id: templateId,
			...z.object(templateCopy).partial().shape,
			updatedAt,
			confirm: confirmIfActive,
		},
		write("admin_automations_templates_update", {
			destructive: true,
			openWorld: true,
		}),
		async ({ id, ...body }) =>
			run(patchAutomationsTemplatesId({ path: { id }, body, client })),
	);
	server.tool(
		"admin_automations_templates_set_archived",
		"Archives or restores an email template " +
			"(PUT /api/admin/automations/templates/{id}/archived). 409 " +
			"TEMPLATE_IN_USE if a flow that is not archived uses it.",
		{ id: templateId, archived: z.boolean() },
		write("admin_automations_templates_set_archived", {
			destructive: false,
			idempotent: true,
		}),
		async ({ id, ...body }) =>
			run(putAutomationsTemplatesIdArchived({ path: { id }, body, client })),
	);
	server.tool(
		"admin_automations_templates_delete",
		"Deletes for good an email template no flow uses and that was never sent " +
			"(DELETE /api/admin/automations/templates/{id}); otherwise 409: archive " +
			`it.${ASK_FIRST}`,
		{ id: templateId, confirm: confirmAlways },
		write("admin_automations_templates_delete", { destructive: true }),
		async ({ id, confirm }) =>
			run(
				deleteAutomationsTemplatesId({
					path: { id },
					body: asConfirmed(confirm),
					client,
				}),
			),
	);

	// ── Results and settings ─────────────────────────────────────────────────
	server.tool(
		"admin_automations_results",
		"Totals and figures of every flow: entered, converted (met the goal), " +
			"sent, clicked, failed, unsubscribed " +
			"(GET /api/admin/automations/results). Achievements have no goal, so " +
			"they never convert.",
		{ days: resultDays },
		read("admin_automations_results"),
		async (q) => run(getAutomationsResults({ query: q, client })),
	);
	server.tool(
		"admin_automations_flows_results",
		"Figures of one flow and of each of its steps " +
			"(GET /api/admin/automations/flows/{id}/results).",
		{ id: flowId, days: resultDays },
		read("admin_automations_flows_results"),
		async ({ id, ...q }) =>
			run(getAutomationsFlowsIdResults({ path: { id }, query: q, client })),
	);
	server.tool(
		"admin_automations_settings",
		"Sender names, caps per person, quiet hours, entries per run, the global " +
			"pause (`pausedAt`; null = not paused), and how many flows are on " +
			"(`activeFlows`) and how many are inside them (`activeEpisodes`, which " +
			`${NOT_PEOPLE}) (GET /api/admin/automations/settings).`,
		read("admin_automations_settings"),
		async () => run(getAutomationsSettings({ client })),
	);
	server.tool(
		"admin_automations_settings_update",
		"Edits those settings for every flow; what you leave out stays " +
			"(PATCH /api/admin/automations/settings). Show the person the value " +
			`before and after.${ASK_FIRST}`,
		{
			senderNameOrganizer: z.string().min(1).max(80).optional(),
			senderNameArtist: z.string().min(1).max(80).optional(),
			replyTo: z.string().email().max(200).optional(),
			dailyCap: z
				.number()
				.int()
				.min(1)
				.max(10)
				.optional()
				.describe("Messages per person per day"),
			weeklyCap: z
				.number()
				.int()
				.min(1)
				.max(50)
				.optional()
				.describe("Messages per person per week; not below `dailyCap`"),
			quietStartHour: z
				.number()
				.int()
				.min(0)
				.max(23)
				.optional()
				.describe("Hour of day from which nothing goes out"),
			quietEndHour: z
				.number()
				.int()
				.min(0)
				.max(23)
				.optional()
				.describe("Hour of day when sending starts again"),
			enrollBatchSize: z
				.number()
				.int()
				.min(1)
				.max(50)
				.optional()
				.describe("How many enter every 15 minutes"),
			confirm: confirmAlways,
		},
		write("admin_automations_settings_update", {
			destructive: true,
			openWorld: true,
		}),
		async ({ confirm, ...body }) =>
			run(
				patchAutomationsSettings({
					body: { ...body, ...asConfirmed(confirm) },
					client,
				}),
			),
	);
	server.tool(
		"admin_automations_set_paused",
		"Stops or resumes ALL automations (PUT /api/admin/automations/pause). To " +
			"stop: only `paused: true`, immediate, no confirmation; when asked, do " +
			"it. ⚠️ `paused: false` sends REAL messages to customers again. In this " +
			"order: 1) read `admin_automations_settings` and run " +
			"`admin_automations_flows_simulate` on each ACTIVE flow of " +
			"`admin_automations_flows`; 2) show the person which flows resume, how " +
			"many would enter each (`count`, `capped`), how many are already inside, " +
			"the caps and quiet hours, and what will go out (step texts); 3) ask " +
			"whether to resume and WAIT for their yes; 4) only then send `confirm: " +
			"true` with the figures of that read. Being asked to resume is not that " +
			"yes: they have not seen the figures yet. On a 409, start over from step " +
			"1, never retry with the numbers of the error.",
		{
			paused: z.boolean(),
			expectedFlows: z
				.number()
				.int()
				.min(0)
				.optional()
				.describe(
					"Only to resume: `activeFlows` of `admin_automations_settings`, as the person saw it",
				),
			expectedInside: z
				.number()
				.int()
				.min(0)
				.optional()
				.describe(
					"Only to resume: `activeEpisodes` of `admin_automations_settings`, as the person saw it",
				),
			confirm: confirmIfActive,
		},
		write("admin_automations_set_paused", {
			destructive: true,
			idempotent: true,
			openWorld: true,
		}),
		async (body) => run(putAutomationsPause({ body, client })),
	);
}
