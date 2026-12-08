import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { app } from "./app.js";
import { createApiKey, createUser, getDb } from "./db.js";
import { readBlob } from "./raw-blobs.js";
import { createTestApp } from "./test-helpers.js";

let testApp: typeof app;
let rawDir: string;
const previousRawDir = process.env.HUSK_RAW_DIR;

async function newKey(username: string): Promise<{ key: string; userId: string }> {
	const key = `husk_${crypto.randomUUID().replaceAll("-", "")}`;
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
	const userId = createUser(username, "x");
	createApiKey({
		userId,
		label: "collector",
		keyHash: Buffer.from(digest).toString("hex"),
		keyPrefix: key.slice(0, 12),
		expiresAt: null,
	});
	return { key, userId };
}

function sha256(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

const content: Uint8Array<ArrayBuffer> = new TextEncoder().encode('{"pid":1,"cwd":"/w"}');
const hash = sha256(content);
const item = { source: "claude-code-sessions", path: "sessions/1.json", sha256: hash, size: 20 };

function check(key: string, items: unknown[]) {
	return testApp.request("/telemetry/ingest/blobs/check", {
		method: "POST",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
		body: JSON.stringify({ host: "laptop", items }),
	});
}

function upload(key: string, sha: string, body: Uint8Array<ArrayBuffer>) {
	const qs = new URLSearchParams({ source: item.source, host: "laptop", path: item.path });
	return testApp.request(`/telemetry/ingest/blobs/${sha}?${qs}`, {
		method: "PUT",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/octet-stream" },
		body,
	});
}

beforeEach(() => {
	rawDir = mkdtempSync(join(tmpdir(), "husk-blobs-"));
	process.env.HUSK_RAW_DIR = rawDir;
	testApp = createTestApp();
});

afterEach(() => {
	rmSync(rawDir, { recursive: true, force: true });
	if (previousRawDir === undefined) Reflect.deleteProperty(process.env, "HUSK_RAW_DIR");
	else process.env.HUSK_RAW_DIR = previousRawDir;
});

describe("blob ingest", () => {
	test("an unknown hash is reported missing, then stored once uploaded", async () => {
		const { key, userId } = await newKey("a");
		expect(await (await check(key, [item])).json()).toEqual({ missing: [hash] });

		expect((await upload(key, hash, content)).status).toBe(201);
		expect(await (await check(key, [item])).json()).toEqual({ missing: [] });
		expect(await readBlob(userId, hash)).toEqual(content);
	});

	test("a body that doesn't match its hash is refused", async () => {
		const { key } = await newKey("a");
		const res = await upload(key, "0".repeat(64), content);
		expect(res.status).toBe(400);
	});

	test("uploading the same blob again is a no-op", async () => {
		const { key } = await newKey("a");
		await upload(key, hash, content);
		expect((await upload(key, hash, content)).status).toBe(200);
		const rows = getDb().query("SELECT * FROM raw_blobs").all();
		expect(rows).toHaveLength(1);
	});

	test("one user's blobs never satisfy another user's check", async () => {
		const a = await newKey("a");
		const b = await newKey("b");
		await upload(a.key, hash, content);
		expect(await (await check(b.key, [item])).json()).toEqual({ missing: [hash] });
	});

	test("each path that held the blob is recorded", async () => {
		const { key } = await newKey("a");
		await upload(key, hash, content);
		await check(key, [{ ...item, path: "sessions/2.json" }]);
		const paths = getDb()
			.query<{ path: string }, []>("SELECT path FROM raw_blob_refs ORDER BY path")
			.all()
			.map((r) => r.path);
		expect(paths).toEqual(["sessions/1.json", "sessions/2.json"]);
	});

	test("requires a key", async () => {
		const res = await testApp.request("/telemetry/ingest/blobs/check", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ host: "laptop", items: [item] }),
		});
		expect(res.status).toBe(401);
	});
});
