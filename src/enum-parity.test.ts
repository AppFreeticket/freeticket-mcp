import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "./server";
import { root, toolOperations } from "./test-support/contract";

/**
 * Every closed list of values a tool accepts must be the contract's list. The
 * tools write their zod enums by hand, so without this a value added in
 * free-admin stays missing here and nothing fails: that is how the `ventas`
 * section was lost, in a tool that replaces the whole access.
 *
 * Only parameters the tool declares are compared; one it leaves out is a
 * choice of the tool.
 */

/** Values of the contract a tool deliberately does not offer, with the reason. */
const OMITTED: Record<string, { values: string[]; reason: string }> = {
	"staff_update_role role": {
		values: ["SUPER_ADMIN"],
		reason: "platform role, not a staff role",
	},
};

/** Enum parameters that exist only in the MCP. */
const MCP_ONLY = ["workspace"];

// biome-ignore lint/suspicious/noExplicitAny: raw JSON Schema / OpenAPI
type Json = any;
/** Parameter path (`items[].kind`) → its values; empty = any value. */
type Values = Map<string, Set<unknown>>;

function collect(schema: Json, doc: Json, path = "", out: Values = new Map()) {
	if (!schema) return out;
	if (schema.$ref) {
		const target = schema.$ref
			.split("/")
			.slice(1)
			.reduce((node: Json, key: string) => node[key], doc);
		return collect(target, doc, path, out);
	}
	const values = out.get(path) ?? new Set();
	out.set(path, values);
	for (const v of schema.enum ?? ("const" in schema ? [schema.const] : []))
		if (v !== null) values.add(v);
	for (const key of ["anyOf", "oneOf", "allOf"])
		for (const branch of schema[key] ?? []) collect(branch, doc, path, out);
	for (const [name, prop] of Object.entries(schema.properties ?? {}))
		collect(prop, doc, path ? `${path}.${name}` : name, out);
	if (schema.items) collect(schema.items, doc, `${path}[]`, out);
	return out;
}

function contractValues(file: string, where: string[]): Values {
	const doc = JSON.parse(readFileSync(join(root, file), "utf8"));
	const out: Values = new Map();
	for (const w of where) {
		const [method, path] = w.split(" ");
		const op = doc.paths[path][method.toLowerCase()];
		for (const p of [
			...(doc.paths[path].parameters ?? []),
			...(op.parameters ?? []),
		])
			if (p.in !== "header") collect(p.schema, doc, p.name, out);
		collect(
			op.requestBody?.content?.["application/json"]?.schema,
			doc,
			"",
			out,
		);
	}
	return out;
}

const specOf = (toolFile: string) =>
	toolFile === "admin.ts"
		? "admin-openapi.json"
		: toolFile === "public.ts"
			? "public-openapi.json"
			: "openapi.json";

const sorted = (values: Iterable<unknown>) => [...values].map(String).sort();

describe("tool enums match the contract", () => {
	const compared = new Map<string, { tool: string[]; contract: string[] }>();
	const toolOnly = new Set<string>();

	beforeAll(async () => {
		const [a, b] = InMemoryTransport.createLinkedPair();
		await buildServer({
			apiUrl: "http://localhost",
			apiKey: "k",
			customerSession: "c",
			adminSession: "s",
		}).connect(a);
		const client = new Client({ name: "test", version: "1" });
		await client.connect(b);
		const { tools } = await client.listTools();
		const ops = toolOperations();
		for (const tool of tools) {
			const entry = ops.get(tool.name);
			if (!entry) throw new Error(`${tool.name}: no contract operation found`);
			const contract = contractValues(
				specOf(entry.file),
				entry.ops.map((o) => o.where),
			);
			for (const [path, values] of collect(
				tool.inputSchema,
				tool.inputSchema,
			)) {
				const theirs = contract.get(path);
				if (!theirs) {
					if (values.size) toolOnly.add(path);
				} else if (values.size || theirs.size)
					compared.set(`${tool.name} ${path}`, {
						tool: sorted(values),
						contract: sorted(theirs),
					});
			}
		}
	});

	it("offers exactly the contract's values", () => {
		const drift = [...compared]
			.map(([key, { tool, contract }]) => ({
				key,
				tool,
				contract: contract.filter((v) => !OMITTED[key]?.values.includes(v)),
			}))
			.filter((d) => d.tool.join() !== d.contract.join());
		expect(drift).toEqual([]);
	});

	it("compares the lists it is meant to watch", () => {
		// If the path matching breaks, the test above passes comparing nothing.
		expect(compared.size).toBeGreaterThan(50);
		expect(compared.get("staff_access_set sections[]")?.tool).toContain(
			"ventas",
		);
		expect([...toolOnly]).toEqual(MCP_ONLY);
	});

	it("has no stale omission", () => {
		for (const [key, { values }] of Object.entries(OMITTED))
			for (const v of values) {
				expect(compared.get(key)?.contract).toContain(v);
				expect(compared.get(key)?.tool).not.toContain(v);
			}
	});
});
