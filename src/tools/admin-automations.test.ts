import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildServer } from "../server";
import { root } from "../test-support/contract";

/**
 * Automations send real messages to customers, so these check what protects
 * them on this side: the exact names free-admin's guide lists, that `confirm`
 * is only ever the caller's, and what a read-only connection leaves out.
 * Boundary: real server and generated SDK; `fetch` is a fake.
 */

/** Same names as free-admin's src/lib/admin-api/mcp-guide.ts. */
const READS = [
	"triggers",
	"options",
	"flows",
	"flows_get",
	"flows_simulate",
	"templates",
	"templates_get",
	"results",
	"flows_results",
	"settings",
];
const PLAIN_WRITES = [
	"flows_create",
	"flows_duplicate",
	"flows_set_archived",
	"flows_pause",
	"templates_create",
	"templates_set_archived",
];
const CONFIRMED = [
	"flows_update",
	"flows_move",
	"flows_delete",
	"flows_activate",
	"steps_add",
	"steps_update",
	"steps_set_enabled",
	"steps_delete",
	"templates_update",
	"templates_delete",
	"settings_update",
	"set_paused",
];
const P = "admin_automations_";
const full = (names: string[]) => names.map((n) => P + n).sort();

type Tool = {
	description: string;
	annotations: Record<string, unknown>;
	handler: (args: unknown, extra: unknown) => Promise<unknown>;
	inputSchema?: { parse: (v: unknown) => unknown };
};
const toolsOf = (readOnly?: boolean) => {
	const all = (
		buildServer({
			apiUrl: "https://api.test",
			adminToken: "ft_admin_test",
			readOnly,
		}) as unknown as { _registeredTools: Record<string, Tool> }
	)._registeredTools;
	return Object.fromEntries(
		Object.entries(all).filter(([n]) => n.startsWith(P)),
	);
};

const calls: { method: string; url: string; body: unknown }[] = [];
beforeEach(() => {
	calls.length = 0;
	vi.stubGlobal("fetch", async (input: Request) => {
		const text = await input.text();
		calls.push({
			method: input.method,
			url: input.url,
			body: text ? JSON.parse(text) : undefined,
		});
		return new Response("{}", {
			headers: { "Content-Type": "application/json" },
		});
	});
});
afterEach(() => vi.unstubAllGlobals());

const call = async (name: string, args: unknown) => {
	const tool = toolsOf()[P + name];
	await tool.handler(tool.inputSchema?.parse(args) ?? {}, {});
	return calls.at(-1);
};

describe("admin_automations_* surface", () => {
	it("registers the 28 tools of the guide", () => {
		expect(Object.keys(toolsOf()).sort()).toEqual(
			full([...READS, ...PLAIN_WRITES, ...CONFIRMED]),
		);
	});

	it("a read-only connection keeps only the reads", () => {
		expect(Object.keys(toolsOf(true)).sort()).toEqual(full(READS));
	});

	it("is destructive exactly where the contract says x-ft-destructive", () => {
		const spec = JSON.parse(
			readFileSync(join(root, "admin-openapi.json"), "utf8"),
		) as { paths: Record<string, Record<string, Record<string, unknown>>> };
		const marked = Object.entries(spec.paths)
			.filter(([p]) => p.startsWith("/automations/"))
			.flatMap(([, item]) => Object.values(item))
			.filter((op) => op["x-ft-destructive"] === true);
		expect(marked).toHaveLength(CONFIRMED.length);
		const tools = toolsOf();
		for (const n of full(CONFIRMED)) {
			expect(tools[n].annotations.destructiveHint, n).toBe(true);
			// All of them can change what goes out, except deleting what never sent.
			expect(tools[n].annotations.openWorldHint, n).toBe(
				!n.endsWith("_delete"),
			);
			expect(tools[n].description, n).toContain("confirm");
		}
		for (const n of full([...READS, ...PLAIN_WRITES]))
			expect(tools[n].annotations.destructiveHint, n).toBe(false);
	});
});

describe("confirm is the person's yes, never the server's", () => {
	const updatedAt = "2026-12-28T10:00:00.000Z";
	const step = { id: "f1", stepId: "s1" };
	const figures = { expectedCount: 12, expectedInside: 3, version: "v1" };
	const ARGS: Record<string, Record<string, unknown>> = {
		flows_update: { id: "f1", priority: 2, updatedAt },
		flows_move: { id: "f1", direction: "up" },
		flows_delete: { id: "f1" },
		flows_activate: { id: "f1", ...figures },
		steps_add: { id: "f1", channel: "EMAIL", dayOffset: 0 },
		steps_update: { ...step, hourOffset: 2 },
		steps_set_enabled: { ...step, enabled: false },
		steps_delete: step,
		templates_update: { id: "t1", subject: "Hola", updatedAt },
		templates_delete: { id: "t1" },
		settings_update: { dailyCap: 2 },
		set_paused: { paused: false, expectedFlows: 2, expectedInside: 3 },
	};

	it.each(CONFIRMED)("%s sends it only when the caller did", async (name) => {
		const without = await call(name, ARGS[name]);
		expect(without?.body).toBeDefined();
		expect(without?.body).not.toHaveProperty("confirm");
		const withYes = await call(name, { ...ARGS[name], confirm: true });
		expect(withYes?.body).toHaveProperty("confirm", true);
	});

	it("turning on sends the figures of the simulation the person saw", async () => {
		const sent = await call("flows_activate", {
			id: "f1",
			...figures,
			confirm: true,
		});
		expect(sent).toEqual({
			method: "POST",
			url: "https://api.test/api/admin/automations/flows/f1/activate",
			body: { ...figures, confirm: true },
		});
	});

	it("turning on without the figures never reaches the API", async () => {
		for (const missing of Object.keys(figures)) {
			const args = { id: "f1", ...figures, confirm: true };
			await expect(
				call("flows_activate", { ...args, [missing]: undefined }),
			).rejects.toThrow();
		}
		expect(calls).toHaveLength(0);
	});

	it("stopping everything takes only `paused: true`", async () => {
		expect((await call("set_paused", { paused: true }))?.body).toEqual({
			paused: true,
		});
	});

	it("the two that release messages ask for simulation, figures, texts and a yes", () => {
		for (const n of ["flows_activate", "set_paused"]) {
			const { description } = toolsOf()[P + n];
			for (const needle of [
				"REAL",
				`${P}flows_simulate`,
				"show the person",
				"inside",
				"caps",
				"text",
				"WAIT for their yes",
				"never retry with the numbers of the error",
			])
				expect(description, `${n}: ${needle}`).toContain(needle);
		}
	});
});

describe("days and hours", () => {
	it("a WhatsApp two hours after the email is day 0, hour 2", async () => {
		const sent = await call("steps_add", {
			id: "f1",
			channel: "WHATSAPP",
			dayOffset: 0,
			hourOffset: 2,
			whatsappTemplate: "bienvenida",
			ctaTarget: "panel",
		});
		expect(sent?.body).toEqual({
			channel: "WHATSAPP",
			dayOffset: 0,
			hourOffset: 2,
			whatsappTemplate: "bienvenida",
			ctaTarget: "panel",
		});
	});

	it.each([
		{ dayOffset: 91 },
		{ dayOffset: -1 },
		{ dayOffset: 0, hourOffset: 24 },
	])("%j is rejected before the API", async (when) => {
		await expect(
			call("steps_add", { id: "f1", channel: "EMAIL", ...when }),
		).rejects.toThrow();
		expect(calls).toHaveLength(0);
	});

	it("two path ids do not swap, and null clears what can be cleared", async () => {
		const step = await call("steps_delete", {
			id: "f1",
			stepId: "s1",
			confirm: true,
		});
		expect(step?.url).toBe(
			"https://api.test/api/admin/automations/flows/f1/steps/s1",
		);
		const flow = await call("flows_update", {
			id: "f1",
			description: null,
			maxAgeDays: null,
			updatedAt: "2026-12-28T10:00:00.000Z",
		});
		expect(flow?.body).toMatchObject({ description: null, maxAgeDays: null });
	});
});
