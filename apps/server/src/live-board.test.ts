import { beforeEach, describe, expect, test } from "bun:test";
import type { LiveSession } from "@husk/contracts";
import type { app } from "./app.js";
import { createApiKey, getDb } from "./db.js";
import { SqliteTelemetryProvider } from "./telemetry-sqlite.js";
import { setTelemetryProvider } from "./telemetry.js";
import { createTestApp, getToken, setupAdmin } from "./test-helpers.js";

let testApp: typeof app;
let telemetry: SqliteTelemetryProvider;
let token: string;

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

async function session(key: string, id: string, startedMinAgo: number) {
	await telemetry.ensureTrace({
		traceId: id,
		apiKeyId: key,
		project: "me/app",
		gitBranch: null,
		agentType: "claude-code",
		startedAt: minutesAgo(startedMinAgo),
	});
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

	await session(key, "waiting", 20);
	await telemetry.upsertSpan({
		traceId: "waiting",
		spanId: "w-turn",
		kind: "turn",
		name: "turn",
		startedAt: minutesAgo(2),
		inputTokens: 10,
		cacheReadTokens: 5000,
		source: "transcript",
	});
	await telemetry.upsertSpan({
		traceId: "waiting",
		spanId: "w-reply",
		parentSpanId: "w-turn",
		kind: "reply",
		name: "reply",
		outputSummary: "Done, tests pass.",
		startedAt: minutesAgo(1),
		source: "transcript",
	});

	await session(key, "busy", 10);
	await telemetry.upsertSpan({
		traceId: "busy",
		spanId: "b-tool",
		kind: "tool",
		name: "tool/Bash",
		toolName: "Bash",
		startedAt: minutesAgo(0.2),
		source: "transcript",
	});

	await session(key, "old", 3 * 24 * 60);
	getDb()
		.query("UPDATE traces SET status = 'ended', ended_at = ? WHERE trace_id = 'old'")
		.run(minutesAgo(2 * 24 * 60));
});

describe("GET /telemetry/live", () => {
	test("orders by state and shows what each session last did", async () => {
		const res = await testApp.request("/telemetry/live", {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(res.status).toBe(200);
		const rows: LiveSession[] = await res.json();
		expect(rows.map((r) => [r.trace_id, r.state])).toEqual([
			["waiting", "needs_you"],
			["busy", "working"],
		]);
		expect(rows[0]?.latest_event?.text).toBe("Done, tests pass.");
		expect(rows[0]?.context_tokens).toBe(5010);
		expect(rows[1]?.latest_event?.tool_name).toBe("Bash");
	});
});
