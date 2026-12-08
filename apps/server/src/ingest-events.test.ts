import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { app } from "./app.js";
import { createApiKey, createUser, getDb } from "./db.js";
import { readArchive } from "./raw-archive.js";
import { SqliteTelemetryProvider } from "./telemetry-sqlite.js";
import { setTelemetryProvider } from "./telemetry.js";
import { createTestApp } from "./test-helpers.js";

let testApp: typeof app;
let rawDir: string;
const previousRawDir = process.env.HUSK_RAW_DIR;

async function makeKey(userId: string): Promise<string> {
	const raw = `husk_${crypto.randomUUID().replaceAll("-", "")}`;
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
	createApiKey({
		userId,
		label: "collector",
		keyHash: Buffer.from(digest).toString("hex"),
		keyPrefix: raw.slice(0, 12),
		expiresAt: null,
	});
	return raw;
}

function post(key: string | null, body: unknown) {
	return testApp.request("/telemetry/ingest/events", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			...(key ? { Authorization: `Bearer ${key}` } : {}),
		},
		body: JSON.stringify(body),
	});
}

const FILE = "projects/-Users-me-code-app/abc.jsonl";
const line = (n: number) => JSON.stringify({ type: "unknown-to-parsers", n });

function batch(offsets: number[], source = "test-source") {
	return {
		host: "laptop",
		collector_version: "0.1.0",
		events: offsets.map((offset) => ({
			source,
			file: FILE,
			offset,
			project: { cwd: "/Users/me/code/app", git_remote: "me/app", git_branch: "main" },
			line: line(offset),
		})),
	};
}

let keyA: string;

beforeEach(async () => {
	rawDir = mkdtempSync(join(tmpdir(), "husk-raw-"));
	process.env.HUSK_RAW_DIR = rawDir;
	testApp = createTestApp();
	setTelemetryProvider(new SqliteTelemetryProvider());
	keyA = await makeKey(createUser("alice", "hash"));
});

afterEach(() => {
	rmSync(rawDir, { recursive: true, force: true });
	if (previousRawDir === undefined) Reflect.deleteProperty(process.env, "HUSK_RAW_DIR");
	else process.env.HUSK_RAW_DIR = previousRawDir;
});

describe("POST /telemetry/ingest/events", () => {
	test("archives new events and reports counts", async () => {
		const res = await post(keyA, batch([0, 120, 300]));
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ received: 3, accepted: 3, duplicates: 0 });

		const stream = getDb()
			.query<{ archive_path: string; last_offset: number; lines: number }, []>(
				"SELECT archive_path, last_offset, lines FROM raw_streams",
			)
			.get();
		expect(stream?.last_offset).toBe(300);
		expect(stream?.lines).toBe(3);
		const archived = await readArchive(stream?.archive_path ?? "");
		expect(archived.map((a) => a.offset)).toEqual([0, 120, 300]);
		expect(archived[1]?.line).toBe(line(120));
		expect(archived[0]?.project).toEqual({
			cwd: "/Users/me/code/app",
			git_remote: "me/app",
			git_branch: "main",
		});
	});

	test("a resent batch is dropped and later lines append", async () => {
		await post(keyA, batch([0, 120]));
		const again = await post(keyA, batch([0, 120]));
		expect(await again.json()).toMatchObject({ accepted: 0, duplicates: 2 });

		const more = await post(keyA, batch([120, 300, 450]));
		expect(await more.json()).toMatchObject({ accepted: 2, duplicates: 1 });

		const stream = getDb()
			.query<{ archive_path: string }, []>("SELECT archive_path FROM raw_streams")
			.get();
		const archived = await readArchive(stream?.archive_path ?? "");
		expect(archived.map((a) => a.offset)).toEqual([0, 120, 300, 450]);
	});

	test("the same file path from another user is a separate stream", async () => {
		const keyB = await makeKey(createUser("bob", "hash"));
		await post(keyA, batch([0, 120]));
		const res = await post(keyB, batch([0, 120]));
		expect(await res.json()).toMatchObject({ accepted: 2 });
		expect(getDb().query<{ n: number }, []>("SELECT COUNT(*) AS n FROM raw_streams").get()?.n).toBe(
			2,
		);
	});

	test("archive paths never contain client-supplied names", async () => {
		await post(keyA, {
			host: "../../etc",
			events: [{ source: "test-source", file: "../../../../etc/passwd", offset: 0, line: "x" }],
		});
		const userDirs = readdirSync(rawDir);
		expect(userDirs).toHaveLength(1);
		const stream = getDb()
			.query<{ archive_path: string }, []>("SELECT archive_path FROM raw_streams")
			.get();
		expect(stream?.archive_path).not.toContain("..");
		expect(stream?.archive_path).not.toContain("passwd");
	});

	test("rejects invalid batches", async () => {
		const badSource = await post(keyA, {
			host: "h",
			events: [{ ...batch([0]).events[0], source: "Bad Source!" }],
		});
		expect(badSource.status).toBe(400);
		const negative = await post(keyA, {
			host: "h",
			events: [{ ...batch([0]).events[0], offset: -1 }],
		});
		expect(negative.status).toBe(400);
		const noHost = await post(keyA, { events: [] });
		expect(noHost.status).toBe(400);
	});

	test("accepts batches above the default 1 MB body limit", async () => {
		const res = await post(keyA, {
			host: "laptop",
			events: [{ source: "test-source", file: FILE, offset: 0, line: "x".repeat(3_000_000) }],
		});
		expect(res.status).toBe(200);
	});

	test("answers 413, not 500, for bodies over the ingest cap", async () => {
		const res = await post(keyA, {
			host: "laptop",
			events: [0, 1, 2].map((offset) => ({
				source: "test-source",
				file: FILE,
				offset,
				line: "x".repeat(6_000_000),
			})),
		});
		expect(res.status).toBe(413);
	});

	test("other routes keep the 1 MB limit", async () => {
		const res = await testApp.request("/ingest", {
			method: "POST",
			headers: { Authorization: `Bearer ${keyA}`, "Content-Type": "application/json" },
			body: JSON.stringify({ summary: "x".repeat(2_000_000) }),
		});
		expect(res.status).toBe(413);
	});

	test("a parse failure leaves the batch to be parsed again on resend", async () => {
		const real = new SqliteTelemetryProvider();
		let failNext = true;
		const flaky = Object.assign(Object.create(real), {
			upsertSpan: async (...args: Parameters<SqliteTelemetryProvider["upsertSpan"]>) => {
				if (failNext) {
					failNext = false;
					throw new Error("database is locked");
				}
				return real.upsertSpan(...args);
			},
		});
		setTelemetryProvider(flaky);
		const line = JSON.stringify({
			type: "user",
			sessionId: "s-retry",
			timestamp: "2026-12-01T10:00:00.000Z",
			promptId: "p1",
			message: { role: "user", content: "hello" },
		});
		const body = {
			host: "laptop",
			events: [{ source: "claude-code", file: "projects/x/s-retry.jsonl", offset: 0, line }],
		};
		expect((await post(keyA, body)).status).toBe(503);
		const retry = await post(keyA, body);
		expect(retry.status).toBe(200);
		expect(await retry.json()).toMatchObject({ accepted: 1, spans: 1 });
	});

	test("a torn archive tail is cut off before the next append", async () => {
		await post(keyA, batch([0, 120]));
		const stream = getDb()
			.query<{ archive_path: string }, []>("SELECT archive_path FROM raw_streams")
			.get();
		const path = join(rawDir, stream?.archive_path ?? "");
		// Simulate a crash mid-write: half a frame left at the end of the file.
		appendFileSync(path, new Uint8Array([0x20, 0x00, 0x00, 0x00, 0x28, 0xb5]));
		await post(keyA, batch([300]));
		const archived = await readArchive(stream?.archive_path ?? "");
		expect(archived.map((a) => a.offset)).toEqual([0, 120, 300]);
	});

	test("requires an API key", async () => {
		const res = await post(null, batch([0]));
		expect(res.status).toBe(401);
	});
});
