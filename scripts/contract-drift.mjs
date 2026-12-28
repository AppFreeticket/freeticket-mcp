/**
 * Compares the published API contracts with the version this repo was built
 * against. When they differ, it opens one `contract-sync` issue, or updates the
 * one it opened before. When they match, it does nothing: whoever syncs closes
 * the issue.
 *
 * Runs daily from .github/workflows/contract-drift.yml. If a contract cannot be
 * read, it throws before touching any issue.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const API = "https://admin.appfreeticket.com/api";
const specVersion = (file) => () =>
	JSON.parse(readFileSync(file, "utf8")).info.version;

export const CONTRACTS = [
	{
		name: "B2B",
		url: `${API}/v1/openapi.json`,
		local: specVersion("openapi.json"),
	},
	{
		name: "Admin",
		url: `${API}/admin/openapi.json`,
		local: specVersion("admin-openapi.json"),
	},
	{
		name: "Public",
		url: `${API}/public/openapi.json`,
		local: specVersion("public-openapi.json"),
	},
];
const HOW_TO_SYNC =
	"To sync: run `FT_OPENAPI_URL=https://admin.appfreeticket.com/api/v1/openapi.json pnpm sync-openapi`, `pnpm sync-openapi:admin` and `pnpm sync-openapi:public`, review the diff and cover what changed.";

const LABEL = "contract-sync";
const BOT = "github-actions[bot]";
const MARKER = "<!-- contract-drift:";

/** Versions end up in an issue: anything that is not `1.2.3` is an error. */
function version(value, what) {
	if (!/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(value))
		throw new Error(`${what}: no valid info.version`);
	return value;
}

async function request(fetch, url, init) {
	const res = await fetch(url, {
		...init,
		signal: AbortSignal.timeout(30_000),
	});
	if (!res.ok) throw new Error(`${url} answered ${res.status}`);
	return res.json();
}

export async function run({ env, fetch, contracts = CONTRACTS }) {
	const rows = [];
	for (const { name, url, local } of contracts)
		rows.push({
			name,
			local: version(local(), `${name} in this repo`),
			published: version((await request(fetch, url))?.info?.version, url),
		});
	if (rows.every((r) => r.local === r.published)) return "in sync";

	// Only the published versions: a new one is news, a new day is not.
	const marker = `${MARKER} ${rows.map((r) => r.published).join(" ")} -->`;
	const body = `${marker}
The published API contracts are not the ones this repo was built against.

| Contract | This repo | Published |
|---|---|---|
${rows.map((r) => `| ${r.name} | ${r.local} | ${r.published} |`).join("\n")}

${HOW_TO_SYNC}

This issue is updated by a daily check. Close it once the versions match; if it is closed before that, the next check opens another one.`;

	const github = (path, method = "GET", data = undefined) =>
		request(
			fetch,
			`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/issues${path}`,
			{
				method,
				headers: {
					Accept: "application/vnd.github+json",
					Authorization: `Bearer ${env.GITHUB_TOKEN}`,
				},
				body: data && JSON.stringify(data),
			},
		);
	const open = await github(`?state=open&labels=${LABEL}&per_page=100`);
	const issue = open.find(
		(i) => i.user?.login === BOT && i.body?.startsWith(MARKER),
	);
	if (!issue) {
		await github("", "POST", {
			title: "Contract out of date",
			body,
			labels: [LABEL],
		});
		return "opened";
	}
	if (issue.body === body) return "already reported";
	await github(`/${issue.number}`, "PATCH", { body });
	if (issue.body.startsWith(marker)) return "updated";
	await github(`/${issue.number}/comments`, "POST", {
		body: `New published versions: ${rows.map((r) => `${r.name} ${r.published}`).join(", ")}.`,
	});
	return "updated and commented";
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
	console.log(await run({ env: process.env, fetch }));
