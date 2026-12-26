import { createHash } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { z } from "zod";

const GITHUB_REPO = "Saturate/HUSK";

/** The Rust target each released collector binary is built for. */
export function collectorTarget(platform: string, arch: string): string | null {
	if (platform === "darwin" && arch === "arm64") return "aarch64-apple-darwin";
	if (platform === "darwin" && arch === "x64") return "x86_64-apple-darwin";
	if (platform === "linux" && arch === "x64") return "x86_64-unknown-linux-musl";
	if (platform === "linux" && arch === "arm64") return "aarch64-unknown-linux-musl";
	return null;
}

/** HUSK_RELEASE_URL replaces GitHub as the download base (mirrors, testing). */
export function assetUrl(version: string, name: string): string {
	const base =
		process.env.HUSK_RELEASE_URL ?? `https://github.com/${GITHUB_REPO}/releases/download`;
	return `${base.replace(/\/+$/, "")}/husk/${version}/${name}`;
}

const releasesSchema = z.array(
	z.object({ tag_name: z.string(), draft: z.boolean(), prerelease: z.boolean() }),
);

/** `v1.2.0` from the newest `husk/v1.2.0` release. The CLI is released from the same repository as `cli/v*`, so GitHub's "latest" can be the wrong product. */
export function newestServerVersion(releases: z.infer<typeof releasesSchema>): string | null {
	for (const release of releases) {
		const version = /^husk\/(v\d.*)$/.exec(release.tag_name)?.[1];
		if (version && !release.draft && !release.prerelease) return version;
	}
	return null;
}

/** The version to install: HUSK_VERSION if set, else the newest server release. */
export async function resolveReleaseVersion(): Promise<string> {
	const pinned = process.env.HUSK_VERSION;
	if (pinned) return pinned.startsWith("v") ? pinned : `v${pinned}`;
	const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=100`, {
		headers: { Accept: "application/vnd.github+json" },
	});
	if (!res.ok) {
		throw new Error(
			`Could not list HUSK releases (GitHub answered ${res.status}). Set HUSK_VERSION to pick one.`,
		);
	}
	const version = newestServerVersion(releasesSchema.parse(await res.json()));
	if (!version) throw new Error("HUSK has no server release yet. Set HUSK_VERSION to pick one.");
	return version;
}

/** The hash from a `shasum -a 256` line. */
export function parseChecksum(text: string): string {
	const hash = text.trim().split(/\s+/)[0] ?? "";
	if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error(`Not a sha256 checksum: ${text.slice(0, 80)}`);
	return hash;
}

async function fetchBytes(url: string): Promise<Uint8Array> {
	const res = await fetch(url, { redirect: "follow" });
	if (!res.ok) throw new Error(`Download failed: ${url} answered ${res.status}`);
	return new Uint8Array(await res.arrayBuffer());
}

/**
 * Download `url` to `dest` only if it matches the `<url>.sha256` published
 * next to it. Written to a temp name first, so a failed check leaves nothing.
 */
export async function downloadVerified(url: string, dest: string): Promise<void> {
	const expected = parseChecksum(new TextDecoder().decode(await fetchBytes(`${url}.sha256`)));
	const bytes = await fetchBytes(url);
	const actual = createHash("sha256").update(bytes).digest("hex");
	if (actual !== expected) {
		throw new Error(`checksum mismatch for ${url}: expected ${expected}, got ${actual}`);
	}
	const tmp = `${dest}.part`;
	try {
		writeFileSync(tmp, bytes);
		renameSync(tmp, dest);
	} finally {
		rmSync(tmp, { force: true });
	}
}
