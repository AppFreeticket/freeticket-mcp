import { createHash } from "node:crypto";
import type { Site, SiteUpdate } from "./client/types.gen";

/** `{ hero: { title } }` → `hero.title`, `{ faq: [{ q }] }` → `faq[0].q`. */
function leaves(
	value: unknown,
	path: string,
	out = new Map<string, unknown>(),
) {
	if (Array.isArray(value))
		value.forEach((v, i) => {
			leaves(v, `${path}[${i}]`, out);
		});
	else if (value !== null && typeof value === "object")
		for (const [k, v] of Object.entries(value)) leaves(v, `${path}.${k}`, out);
	else if (value !== undefined) out.set(path, value);
	return out;
}

/**
 * What a `PUT /site` would change, one line per field. `config` is a full
 * replacement, so a stored field the body leaves out is a change too: it is
 * cleared or goes back to its default. `identity` is partial, and `""` clears
 * a value just like null.
 */
export function siteChanges(current: Site, body: SiteUpdate): string[] {
	const lines: string[] = [];
	if (body.config) {
		const before = leaves(current.config, "config");
		const after = leaves(body.config, "config");
		for (const path of new Set([...before.keys(), ...after.keys()])) {
			const from = JSON.stringify(before.get(path));
			const to = JSON.stringify(after.get(path));
			if (from !== to)
				lines.push(
					`${path}: ${from ?? "(not set)"} -> ${to ?? "(LEFT OUT: lost)"}`,
				);
		}
	}
	const before = leaves(current.identity, "identity");
	for (const [path, value] of leaves(body.identity, "identity")) {
		const from = JSON.stringify(before.get(path) ?? null);
		const to = JSON.stringify(value || null);
		if (from !== to) lines.push(`${path}: ${from} -> ${to}`);
	}
	return lines;
}

/**
 * Ties a confirmation to one body AND to the site it was compared with: if
 * either changes, the token no longer matches and the changes are shown again.
 * Stateless on purpose (the hosted server keeps no session between calls). It
 * is not a secret: it proves the changes were returned, not who saw them.
 */
export function siteToken(current: Site, body: SiteUpdate): string {
	return createHash("sha256")
		.update(JSON.stringify([current, body]))
		.digest("hex")
		.slice(0, 16);
}
