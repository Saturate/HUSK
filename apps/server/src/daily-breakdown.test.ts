import { beforeEach, describe, expect, test } from "bun:test";
import type { app } from "./app.js";
import { createApiKey } from "./db.js";
import { SqliteTelemetryProvider } from "./telemetry-sqlite.js";
import { setTelemetryProvider } from "./telemetry.js";
import { createTestApp, getToken, setupAdmin } from "./test-helpers.js";

let testApp: typeof app;
let telemetry: SqliteTelemetryProvider;
let token: string;

async function session(apiKeyId: string, id: string, agent: string, day: string, cost: number) {
	await telemetry.ensureTrace({
		traceId: id,
		apiKeyId,
		project: "me/app",
		gitBranch: null,
		agentType: agent,
		startedAt: `${day}T10:00:00.000Z`,
	});
	await telemetry.upsertSpan({
		traceId: id,
		spanId: `${id}-turn`,
		kind: "turn",
		name: "turn",
		startedAt: `${day}T10:00:00.000Z`,
		model: "claude-opus-5-5",
		inputTokens: 10,
		outputTokens: 20,
		cacheReadTokens: 1000,
		cacheCreateTokens: 100,
		costUsd: cost,
		source: "transcript",
	});
	await telemetry.recomputeTraceTotals(id);
}

beforeEach(async () => {
	testApp = createTestApp();
	telemetry = new SqliteTelemetryProvider();
	setTelemetryProvider(telemetry);
	const admin = await setupAdmin(testApp);
	token = await getToken(testApp);
	const key = createApiKey({
		userId: admin.id,
		label: "k",
		keyHash: "h",
		keyPrefix: "husk_x",
		expiresAt: null,
	});
	await session(key, "a", "claude-code", "2026-12-01", 1.5);
	await session(key, "b", "claude-code", "2026-12-01", 0.5);
	await session(key, "c", "codex", "2026-12-03", 2);
});

describe("GET /telemetry/stats/daily-breakdown", () => {
	test("sums cost, sessions and every token type per day and agent", async () => {
		const res = await testApp.request("/telemetry/stats/daily-breakdown?by=agent&from=2026-11-30", {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual([
			{
				date: "2026-12-01",
				key: "claude-code",
				cost_usd: 2,
				sessions: 2,
				input_tokens: 20,
				output_tokens: 40,
				cache_read_tokens: 2000,
				cache_create_tokens: 200,
			},
			{
				date: "2026-12-03",
				key: "codex",
				cost_usd: 2,
				sessions: 1,
				input_tokens: 10,
				output_tokens: 20,
				cache_read_tokens: 1000,
				cache_create_tokens: 100,
			},
		]);
	});

	test("groups by model and rejects unknown dimensions", async () => {
		const byModel = await testApp.request("/telemetry/stats/daily-breakdown?by=model", {
			headers: { Authorization: `Bearer ${token}` },
		});
		const rows: { key: string }[] = await byModel.json();
		expect(new Set(rows.map((r) => r.key))).toEqual(new Set(["claude-opus-5-5"]));
		const bad = await testApp.request("/telemetry/stats/daily-breakdown?by=color", {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(bad.status).toBe(400);
	});
});
