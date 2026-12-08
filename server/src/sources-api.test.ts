import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { app } from "./app.js";
import { createApiKey } from "./db.js";
import { SqliteTelemetryProvider } from "./telemetry-sqlite.js";
import { setTelemetryProvider } from "./telemetry.js";
import { createRegularUser, createTestApp, getToken, setupAdmin } from "./test-helpers.js";

let testApp: typeof app;
let rawDir: string;
const previousRawDir = process.env.HUSK_RAW_DIR;

async function keyFor(userId: string): Promise<string> {
	const key = `husk_${crypto.randomUUID().replaceAll("-", "")}`;
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
	createApiKey({
		userId,
		label: "collector",
		keyHash: Buffer.from(digest).toString("hex"),
		keyPrefix: key.slice(0, 12),
		expiresAt: null,
	});
	return key;
}

function events(key: string, host: string, source: string, file: string, lines: number) {
	return testApp.request("/telemetry/ingest/events", {
		method: "POST",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
		body: JSON.stringify({
			host,
			events: Array.from({ length: lines }, (_, i) => ({
				source,
				file,
				offset: i,
				line: JSON.stringify({ n: i }),
			})),
		}),
	});
}

async function blob(key: string, host: string, path: string, text: string) {
	const bytes = new TextEncoder().encode(text);
	const sha = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
	const qs = new URLSearchParams({ source: "claude-code-file-history", host, path });
	await testApp.request(`/telemetry/ingest/blobs/${sha}?${qs}`, {
		method: "PUT",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/octet-stream" },
		body: bytes,
	});
}

interface SourceRow {
	username?: string;
	host: string;
	source: string;
	kind: "lines" | "files";
	items: number;
	lines: number | null;
	bytes: number;
	last_seen: string;
}

async function sources(token: string, all = false): Promise<SourceRow[]> {
	const res = await testApp.request(`/telemetry/sources${all ? "?all=1" : ""}`, {
		headers: { Authorization: `Bearer ${token}` },
	});
	expect(res.status).toBe(200);
	return res.json();
}

beforeEach(() => {
	rawDir = mkdtempSync(join(tmpdir(), "husk-sources-"));
	process.env.HUSK_RAW_DIR = rawDir;
	testApp = createTestApp();
	setTelemetryProvider(new SqliteTelemetryProvider());
});

afterEach(() => {
	rmSync(rawDir, { recursive: true, force: true });
	if (previousRawDir === undefined) Reflect.deleteProperty(process.env, "HUSK_RAW_DIR");
	else process.env.HUSK_RAW_DIR = previousRawDir;
});

describe("GET /telemetry/sources", () => {
	test("summarizes what each host sent, per source", async () => {
		const admin = await setupAdmin(testApp);
		const token = await getToken(testApp);
		const key = await keyFor(admin.id);
		await events(key, "laptop", "codex", "a.jsonl", 3);
		await events(key, "laptop", "codex", "b.jsonl", 2);
		await events(key, "desktop", "pi", "c.jsonl", 1);
		await blob(key, "laptop", "file-history/s/a@v1", "one");
		await blob(key, "laptop", "file-history/s/b@v1", "one");

		const rows = await sources(token);
		const codex = rows.find((r) => r.host === "laptop" && r.source === "codex");
		expect(codex).toMatchObject({ kind: "lines", items: 2, lines: 5 });
		expect(codex?.last_seen).toMatch(/Z$/);
		const files = rows.find((r) => r.source === "claude-code-file-history");
		expect(files).toMatchObject({ kind: "files", items: 2, lines: null, bytes: 3 });
		expect(rows.find((r) => r.host === "desktop")?.source).toBe("pi");
		expect(rows.every((r) => r.username === undefined)).toBe(true);
	});

	test("users see only their own; admins can ask for everyone", async () => {
		const admin = await setupAdmin(testApp);
		const adminToken = await getToken(testApp);
		await events(await keyFor(admin.id), "laptop", "codex", "a.jsonl", 1);
		const other = await createRegularUser(testApp, adminToken);
		await events(await keyFor(other.id), "theirs", "pi", "x.jsonl", 1);

		expect((await sources(other.token)).map((r) => r.host)).toEqual(["theirs"]);
		expect((await sources(other.token, true)).map((r) => r.host)).toEqual(["theirs"]);
		const everyone = await sources(adminToken, true);
		expect(everyone.map((r) => `${r.username}@${r.host}`).sort()).toEqual([
			"admin@laptop",
			"user1@theirs",
		]);
	});
});
