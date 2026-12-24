import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolResult } from "./api";
import { buildServer } from "./server";

/** site_put saves only what it already returned as `changes` for that body. */
const modules = Object.fromEntries(
	"shows membresias enVivo media listaDeEspera newsletter tienda comunidad encuentros formularios compraEnSitio"
		.split(" ")
		.map((m) => [m, true]),
);
const config = {
	version: 1,
	modules,
	hero: { title: "Hi", subtitle: "There" },
	seo: {},
	faq: [{ q: "Q1", a: "A1" }],
};
const site = () => ({
	domain: "example.com",
	status: "ACTIVE",
	config: structuredClone(config),
	identity: {
		name: "Band",
		bio: "Bio",
		logoUrl: null,
		socials: { instagram: null, tiktok: null, youtube: null },
	},
});

describe("site_put", () => {
	let live: ReturnType<typeof site>;
	let getStatus: number;
	let puts: unknown[];
	let client: Client;

	beforeEach(async () => {
		live = site();
		getStatus = 200;
		puts = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (req: Request) => {
				const json = (body: unknown, status = 200) =>
					new Response(JSON.stringify(body), {
						status,
						headers: { "content-type": "application/json" },
					});
				if (req.method === "PUT") {
					puts.push(await req.json());
					return json({ data: live });
				}
				return getStatus === 200
					? json({ data: live })
					: json({ error: { code: "NOT_FOUND", message: "No site" } }, 404);
			}),
		);
		const [a, b] = InMemoryTransport.createLinkedPair();
		await buildServer({ apiUrl: "http://localhost", apiKey: "k" }).connect(a);
		client = new Client({ name: "t", version: "1" });
		await client.connect(b);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	const call = async (args: Record<string, unknown>) => {
		const res = (await client.callTool({
			name: "site_put",
			arguments: args,
		})) as ToolResult;
		const text = res.content[0].text;
		return { isError: res.isError, text };
	};
	const body = { config: { ...config, hero: { title: "Bye" } } };

	it("first call saves nothing and lists what is left out; the token saves", async () => {
		const first = JSON.parse((await call(body)).text);
		expect(first.saved).toBe(false);
		expect(first.changes).toEqual([
			'config.hero.title: "Hi" -> "Bye"',
			'config.hero.subtitle: "There" -> (LEFT OUT: lost)',
		]);
		expect(puts).toEqual([]);
		await call({ ...body, confirmToken: first.confirmToken });
		expect(puts).toEqual([body]);
	});

	it("the token is void if the body or the live site changes", async () => {
		const { confirmToken } = JSON.parse((await call(body)).text);
		const other = { config: { ...body.config, faq: [] } };
		expect(
			JSON.parse((await call({ ...other, confirmToken })).text).saved,
		).toBe(false);
		live.config.hero.title = "Edited by someone else";
		const again = JSON.parse((await call({ ...body, confirmToken })).text);
		expect(again.saved).toBe(false);
		expect(again.confirmToken).not.toBe(confirmToken);
		expect(puts).toEqual([]);
	});

	it("rejects a config with a missing module or a read-only field", async () => {
		const { shows: _, ...rest } = modules;
		const missing = await call({ config: { ...config, modules: rest } });
		expect(missing.isError).toBe(true);
		const name = await call({ identity: { name: "Other" } });
		expect(name.isError).toBe(true);
		expect(puts).toEqual([]);
	});

	it("never writes when the current site cannot be read", async () => {
		getStatus = 404;
		const res = await call({ ...body, confirmToken: "x" });
		expect(res.isError).toBe(true);
		expect(res.text).toContain("NOT_FOUND");
		expect(puts).toEqual([]);
	});

	it("identity is partial and an empty text clears", async () => {
		const res = JSON.parse((await call({ identity: { bio: "" } })).text);
		expect(res.changes).toEqual(['identity.bio: "Bio" -> null']);
	});
});
