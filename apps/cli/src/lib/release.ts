import { createHash } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";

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
export function assetUrl(tag: string, name: string): string {
	const base =
		process.env.HUSK_RELEASE_URL ?? `https://github.com/${GITHUB_REPO}/releases/download`;
	return `${base.replace(/\/+$/, "")}/${tag}/${name}`;
}

/** The release to install: HUSK_VERSION if set, else the latest release. */
export async function resolveReleaseTag(): Promise<string> {
	const pinned = process.env.HUSK_VERSION;
	if (pinned) return pinned.startsWith("v") ? pinned : `v${pinned}`;
	const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
		headers: { Accept: "application/vnd.github+json" },
	});
	if (!res.ok) {
		throw new Error(
			`Could not find the latest HUSK release (GitHub answered ${res.status}). Set HUSK_VERSION to pick one.`,
		);
	}
	const body: unknown = await res.json();
	if (typeof body === "object" && body !== null && "tag_name" in body && typeof body.tag_name === "string") {
		return body.tag_name;
	}
	throw new Error("GitHub's latest-release response has no tag_name");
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
