import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assetUrl, collectorTarget, downloadVerified, newestServerVersion, parseChecksum } from "./release.js";

describe("collectorTarget", () => {
	test("maps the four released platforms", () => {
		expect(collectorTarget("darwin", "arm64")).toBe("aarch64-apple-darwin");
		expect(collectorTarget("darwin", "x64")).toBe("x86_64-apple-darwin");
		expect(collectorTarget("linux", "x64")).toBe("x86_64-unknown-linux-musl");
		expect(collectorTarget("linux", "arm64")).toBe("aarch64-unknown-linux-musl");
	});

	test("has no build for other platforms", () => {
		expect(collectorTarget("win32", "x64")).toBeNull();
		expect(collectorTarget("linux", "ia32")).toBeNull();
	});
});

describe("assetUrl", () => {
	test("points at the version's release download", () => {
		expect(assetUrl("v1.2.0", "husk-server-1.2.0.tar.gz")).toBe(
			"https://github.com/Saturate/HUSK/releases/download/husk/v1.2.0/husk-server-1.2.0.tar.gz",
		);
	});
});

describe("newestServerVersion", () => {
	const release = (tag_name: string, over = {}) => ({
		tag_name,
		draft: false,
		prerelease: false,
		...over,
	});

	test("skips CLI releases, drafts and prereleases", () => {
		expect(
			newestServerVersion([
				release("cli/v0.3.0"),
				release("husk/v1.3.0", { draft: true }),
				release("husk/v1.3.0-rc.1", { prerelease: true }),
				release("husk/v1.2.0"),
				release("husk/v1.1.0"),
			]),
		).toBe("v1.2.0");
	});

	test("finds nothing when only the CLI was released", () => {
		expect(newestServerVersion([release("cli/v0.2.3")])).toBeNull();
	});
});

describe("parseChecksum", () => {
	test("reads the hash from shasum output", () => {
		const hash = "a".repeat(64);
		expect(parseChecksum(`${hash}  husk-server-1.2.0.tar.gz\n`)).toBe(hash);
	});

	test("rejects anything that isn't a sha256", () => {
		expect(() => parseChecksum("not a hash")).toThrow();
	});
});

function serve(files: Record<string, string>) {
	return Bun.serve({
		port: 0,
		fetch(req) {
			const body = files[new URL(req.url).pathname];
			return body === undefined ? new Response("nope", { status: 404 }) : new Response(body);
		},
	});
}

const sha = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

describe("downloadVerified", () => {
	test("saves the file when its checksum matches", async () => {
		const server = serve({ "/a.tgz": "payload", "/a.tgz.sha256": `${sha("payload")}  a.tgz\n` });
		const dest = join(mkdtempSync(join(tmpdir(), "husk-dl-")), "a.tgz");
		try {
			await downloadVerified(`http://localhost:${server.port}/a.tgz`, dest);
			expect(readFileSync(dest, "utf-8")).toBe("payload");
		} finally {
			server.stop(true);
		}
	});

	test("refuses a file whose checksum doesn't match, and leaves nothing behind", async () => {
		const server = serve({ "/a.tgz": "tampered", "/a.tgz.sha256": `${sha("payload")}  a.tgz\n` });
		const dest = join(mkdtempSync(join(tmpdir(), "husk-dl-")), "a.tgz");
		try {
			await expect(downloadVerified(`http://localhost:${server.port}/a.tgz`, dest)).rejects.toThrow(
				/checksum/,
			);
			expect(() => readFileSync(dest)).toThrow();
		} finally {
			server.stop(true);
		}
	});
});
