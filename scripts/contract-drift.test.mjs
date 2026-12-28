import { expect, test } from "vitest";
import { CONTRACTS, run } from "./contract-drift.mjs";

const equal = (actual, expected) => expect(actual).toEqual(expected);

const env = {
	GITHUB_API_URL: "https://github.test",
	GITHUB_REPOSITORY: "o/r",
	GITHUB_TOKEN: "t",
};
const contracts = [
	{ name: "B2B", url: "https://api.test", local: () => "1.0.0" },
];

/** A fake GitHub and a fake API: nothing here reaches the network. */
function world(published, issues = []) {
	const writes = [];
	const fetch = async (url, init = {}) => {
		if (url === "https://api.test")
			return published === null
				? new Response("down", { status: 503 })
				: Response.json({ info: { version: published } });
		const { method = "GET" } = init;
		if (method === "GET") return Response.json(issues);
		const data = JSON.parse(init.body);
		writes.push(
			`${method} ${url.replace("https://github.test/repos/o/r", "")}`,
		);
		if (method === "PATCH") issues[0].body = data.body;
		else if (url.endsWith("/issues"))
			issues.push({
				number: 7,
				user: { login: "github-actions[bot]" },
				body: data.body,
			});
		return Response.json({});
	};
	return { issues, writes, run: () => run({ env, fetch, contracts }) };
}

test("same version: no issue", async () => {
	const w = world("1.0.0");
	equal(await w.run(), "in sync");
	equal(w.writes, []);
});

test("opens one issue and stays quiet the next days", async () => {
	const w = world("1.1.0");
	equal(await w.run(), "opened");
	equal(await w.run(), "already reported");
	equal(w.writes, ["POST /issues"]);
	equal(w.issues[0].body.includes("| B2B | 1.0.0 | 1.1.0 |"), true);
});

test("a newer version updates that issue with one comment", async () => {
	const { issues } = world("1.1.0");
	await world("1.1.0", issues).run();
	const w = world("1.2.0", issues);
	equal(await w.run(), "updated and commented");
	equal(await w.run(), "already reported");
	equal(w.writes, ["PATCH /issues/7", "POST /issues/7/comments"]);
});

test("ignores issues opened by someone else", async () => {
	const body = "<!-- contract-drift: 1.1.0 -->";
	const w = world("1.1.0", [{ number: 1, user: { login: "x" }, body }]);
	equal(await w.run(), "opened");
});

for (const [what, published] of [
	["a failed download", null],
	["a version that is not one", "1.1.0 | @someone"],
])
	test(`${what} fails without touching issues`, async () => {
		const w = world(published);
		equal(
			await w.run().then(
				() => "ok",
				() => "failed",
			),
			"failed",
		);
		equal(w.writes, []);
	});

test("the versions of this repo can be read", () => {
	for (const c of CONTRACTS) equal(/^\d+\.\d+\.\d+$/.test(c.local()), true);
});
