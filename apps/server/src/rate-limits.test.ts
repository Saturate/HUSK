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

function statusLine(observedAt: number, fivePct: number) {
	return JSON.stringify({
		observed_at: observedAt,
		status: {
			session_id: "s1",
			model: { id: "claude-opus-5-5" },
			rate_limits: {
				five_hour: { used_percentage: fivePct, resets_at: 1796760000 },
				seven_day: { used_percentage: 40, resets_at: 1797000000 },
				spend_limit: { used_percentage: 10, used_usd: 5, limit_usd: 50, resets_at: 1797500000 },
			},
		},
	});
}

const codexLine = JSON.stringify({
	timestamp: "2026-12-08T10:00:00.000Z",
	type: "event_msg",
	payload: {
		type: "token_count",
		rate_limits: {
			primary: { used_percent: 7, window_minutes: 300, resets_at: 1796760100 },
			secondary: { used_percent: 2, window_minutes: 10080, resets_at: 1797000100 },
		},
	},
});

function send(
	key: string,
	events: { source: string; file: string; offset: number; line: string }[],
) {
	return testApp.request("/telemetry/ingest/events", {
		method: "POST",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
		body: JSON.stringify({ host: "laptop", events }),
	});
}

interface Sample {
	agent: string;
	window: string;
	used_percent: number;
	resets_at: string;
	used_usd: number | null;
	limit_usd: number | null;
}

async function latest(token: string): Promise<Sample[]> {
	const res = await testApp.request("/telemetry/rate-limits", {
		headers: { Authorization: `Bearer ${token}` },
	});
	expect(res.status).toBe(200);
	return res.json();
}

beforeEach(() => {
	rawDir = mkdtempSync(join(tmpdir(), "husk-ratelimits-"));
	process.env.HUSK_RAW_DIR = rawDir;
	testApp = createTestApp();
	setTelemetryProvider(new SqliteTelemetryProvider());
});

afterEach(() => {
	rmSync(rawDir, { recursive: true, force: true });
	if (previousRawDir === undefined) Reflect.deleteProperty(process.env, "HUSK_RAW_DIR");
	else process.env.HUSK_RAW_DIR = previousRawDir;
});

describe("rate limits", () => {
	test("status line and Codex samples give the latest usage per agent and window", async () => {
		const admin = await setupAdmin(testApp);
		const token = await getToken(testApp);
		const key = await keyFor(admin.id);
		const res = await send(key, [
			{
				source: "claude-code-statusline",
				file: "statusline.jsonl",
				offset: 0,
				line: statusLine(1796740000000, 20),
			},
			{
				source: "claude-code-statusline",
				file: "statusline.jsonl",
				offset: 100,
				line: statusLine(1796741000000, 35),
			},
			{
				source: "codex",
				file: "sessions/rollout-2026-12-08T10-00-00-0199aaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl",
				offset: 0,
				line: codexLine,
			},
		]);
		expect(res.status).toBe(200);

		const samples = await latest(token);
		const byKey = new Map(samples.map((s) => [`${s.agent}/${s.window}`, s]));
		expect(byKey.get("claude-code/five_hour")?.used_percent).toBe(35);
		expect(byKey.get("claude-code/five_hour")?.resets_at).toBe(
			new Date(1796760000 * 1000).toISOString(),
		);
		expect(byKey.get("claude-code/seven_day")?.used_percent).toBe(40);
		expect(byKey.get("claude-code/spend")?.limit_usd).toBe(50);
		expect(byKey.get("codex/five_hour")?.used_percent).toBe(7);
		expect(byKey.get("codex/seven_day")?.used_percent).toBe(2);
		expect(samples).toHaveLength(5);
	});

	test("resending a sample adds nothing", async () => {
		const admin = await setupAdmin(testApp);
		const key = await keyFor(admin.id);
		const event = {
			source: "claude-code-statusline",
			file: "statusline.jsonl",
			offset: 0,
			line: statusLine(1796740000000, 20),
		};
		await send(key, [event]);
		await send(key, [{ ...event, file: "statusline.jsonl.1" }]);
		const { getDb } = await import("./db.js");
		expect(getDb().query("SELECT * FROM rate_limit_samples").all()).toHaveLength(3);
	});

	test("users only see their own limits", async () => {
		const admin = await setupAdmin(testApp);
		const adminToken = await getToken(testApp);
		await send(await keyFor(admin.id), [
			{
				source: "claude-code-statusline",
				file: "statusline.jsonl",
				offset: 0,
				line: statusLine(1796740000000, 20),
			},
		]);
		const other = await createRegularUser(testApp, adminToken);
		expect(await latest(other.token)).toEqual([]);
	});
});
