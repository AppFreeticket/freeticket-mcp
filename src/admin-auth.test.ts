import { afterEach, describe, expect, it, vi } from "vitest";
import { credsFromEnv, makeAdminClient } from "./api";
import { buildServer, toolNames } from "./server";

/** The admin_* credentials: token first, else the session; never both. */
const requestFrom = async (creds: {
	adminToken?: string;
	adminSession?: string;
}) => {
	const seen: Request[] = [];
	vi.stubGlobal("fetch", async (r: Request) => {
		seen.push(r);
		return new Response("{}", {
			headers: { "Content-Type": "application/json" },
		});
	});
	await makeAdminClient({ apiUrl: "https://api.test", ...creds }).get({
		url: "/me",
	});
	return seen[0];
};

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

describe("superadmin credentials", () => {
	it("the token goes as a Bearer and the cookie stays out", async () => {
		const r = await requestFrom({
			adminToken: "ft_admin_x",
			adminSession: "s",
		});
		expect(r.url).toBe("https://api.test/api/admin/me");
		expect(r.headers.get("authorization")).toBe("Bearer ft_admin_x");
		expect(r.headers.get("cookie")).toBeNull();
	});

	it("the session goes under the https cookie name and the http one", async () => {
		const r = await requestFrom({ adminSession: "abc.def%3D" });
		expect(r.headers.get("authorization")).toBeNull();
		expect(r.headers.get("cookie")).toBe(
			"__Secure-better-auth.session_token=abc.def%3D; better-auth.session_token=abc.def%3D",
		);
	});

	it.each([
		["FT_ADMIN_TOKEN", " ft_admin_x\n", "adminToken", "ft_admin_x"],
		["FT_ADMIN_SESSION", "sess", "adminSession", "sess"],
	] as const)("%s alone registers the admin tools", (name, value, key, expected) => {
		vi.stubEnv("FT_ADMIN_TOKEN", "");
		vi.stubEnv("FT_ADMIN_SESSION", "");
		vi.stubEnv(name, value);
		const creds = credsFromEnv();
		expect(creds[key]).toBe(expected);
		const names = toolNames(buildServer(creds));
		expect(names).toContain("admin_whoami");
		expect(names).toContain("admin_automations_flows_activate");
	});

	it("without either there are none", () => {
		vi.stubEnv("FT_ADMIN_TOKEN", "  ");
		vi.stubEnv("FT_ADMIN_SESSION", "");
		const names = [...toolNames(buildServer(credsFromEnv()))];
		expect(names.filter((n) => n.startsWith("admin_"))).toEqual([]);
	});
});
