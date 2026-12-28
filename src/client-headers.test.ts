import { afterEach, describe, expect, it, vi } from "vitest";
import { makeB2bClient, makePublicClient } from "./api";
import { clientHeaders, clientInfo, sanitize } from "./client-headers";
import { VERSION } from "./version";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("clientHeaders", () => {
	it("always says mcp and our version, even without a tag", () => {
		expect(clientHeaders()).toEqual({
			"X-FT-Client": "mcp",
			"X-FT-Server-Version": VERSION,
		});
	});

	it("carries the MCP client's name, version and the transport", () => {
		expect(
			clientHeaders({ transport: "http", name: "claude-ai", version: "0.1.0" }),
		).toEqual({
			"X-FT-Client": "mcp",
			"X-FT-Server-Version": VERSION,
			"X-FT-Transport": "http",
			"X-FT-Client-Name": "claude-ai",
			"X-FT-Client-Version": "0.1.0",
		});
	});

	it("reads the client lazily over stdio (known only after initialize)", () => {
		// eslint-disable-next-line prefer-const -- read lazily before it is assigned.
		let info: { name?: string; version?: string } | undefined;
		const tag = { transport: "stdio" as const, info: () => info };
		expect(clientHeaders(tag)["X-FT-Client-Name"]).toBeUndefined();
		info = { name: "cursor-vscode", version: "1.0.0" };
		expect(clientHeaders(tag)).toMatchObject({
			"X-FT-Transport": "stdio",
			"X-FT-Client-Name": "cursor-vscode",
			"X-FT-Client-Version": "1.0.0",
		});
	});

	it("truncates the name to 64 and the version to 32, ASCII only", () => {
		const h = clientHeaders({
			transport: "http",
			name: `Clïent\n${"x".repeat(200)}`,
			version: "9".repeat(80),
		});
		expect(h["X-FT-Client-Name"]).toHaveLength(64);
		expect(h["X-FT-Client-Name"]).toMatch(/^Cl-ent x+$/);
		expect(h["X-FT-Client-Version"]).toHaveLength(32);
		// Header-safe: fetch would throw on a non-Latin-1 value.
		expect(() => new Headers(h)).not.toThrow();
	});

	it("keeps only [A-Za-z0-9._ -], replacing the rest with '-' (free-admin's charset)", () => {
		expect(
			clientInfo({ name: "Claude Desktop/1.0 (mac)", version: "1.2.3+build" }),
		).toEqual({ name: "Claude Desktop-1.0 -mac-", version: "1.2.3-build" });
		expect(clientInfo({ name: "cursor-vscode_2.x" }).name).toBe(
			"cursor-vscode_2.x",
		);
		expect(clientInfo({ name: 'a"b;c\r\nSet-Cookie: x' }).name).toBe(
			"a-b-c Set-Cookie- x",
		);
	});

	it("drops empty or non-string clientInfo fields", () => {
		expect(clientInfo({ name: "   ", version: 3 })).toEqual({});
		expect(clientInfo("nope")).toEqual({});
		expect(sanitize(undefined, 10)).toBeUndefined();
	});
});

describe("generated clients send the X-FT-* headers", () => {
	function captureFetch() {
		const seen: Request[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: Request) => {
				seen.push(input);
				return new Response("{}", {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}),
		);
		return seen;
	}

	it("B2B client: headers next to the credential, on every call", async () => {
		const seen = captureFetch();
		const client = makeB2bClient({
			apiUrl: "https://api.test",
			apiKey: "ft_test",
			workspaceId: "ws_1",
			client: { transport: "http", name: "ChatGPT", version: "2.0" },
		});
		await client.get({ url: "/me" });
		await client.get({ url: "/events" });
		expect(seen).toHaveLength(2);
		for (const r of seen) {
			expect(r.headers.get("authorization")).toBe("Bearer ft_test");
			expect(r.headers.get("x-workspace-id")).toBe("ws_1");
			expect(r.headers.get("x-ft-client")).toBe("mcp");
			expect(r.headers.get("x-ft-client-name")).toBe("ChatGPT");
			expect(r.headers.get("x-ft-client-version")).toBe("2.0");
			expect(r.headers.get("x-ft-server-version")).toBe(VERSION);
			expect(r.headers.get("x-ft-transport")).toBe("http");
		}
	});

	it("public client: anonymous, still tagged", async () => {
		const seen = captureFetch();
		await makePublicClient("https://api.test", { transport: "stdio" }).get({
			url: "/events",
		});
		expect(seen[0].headers.get("x-ft-client")).toBe("mcp");
		expect(seen[0].headers.get("x-ft-transport")).toBe("stdio");
		expect(seen[0].headers.get("authorization")).toBeNull();
	});
});
