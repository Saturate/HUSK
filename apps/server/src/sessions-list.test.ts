import { beforeEach, describe, expect, test } from "bun:test";
import type { SessionRow } from "@husk/contracts";
import type { app } from "./app.js";
import { createApiKey } from "./db.js";
import { SqliteTelemetryProvider } from "./telemetry-sqlite.js";
import { setTelemetryProvider } from "./telemetry.js";
import { createTestApp, getToken, setupAdmin } from "./test-helpers.js";

let testApp: typeof app;
let telemetry: SqliteTelemetryProvider;
let token: string;

const T0 = "2026-12-01T10:00:00.000Z";

async function busySession(apiKeyId: string) {
	await telemetry.ensureTrace({
		traceId: "busy",
		apiKeyId,
		project: "me/app",
		gitBranch: null,
		agentType: "claude-code",
		startedAt: T0,
	});
	await telemetry.setTraceTitle("busy", "Fix the flaky login test", "ai");
	const turn = (id: string, at: string, input: number, cacheRead: number) =>
		telemetry.upsertSpan({
			traceId: "busy",
			spanId: id,
			kind: "turn",
			name: "turn",
			startedAt: at,
			model: "claude-opus-5-5",
			inputTokens: input,
			outputTokens: 5,
			cacheReadTokens: cacheRead,
			cacheCreateTokens: 10,
			source: "transcript",
		});
	await turn("t1", T0, 100, 1000);
	await turn("t2", "2026-12-01T10:20:00.000Z", 50, 40_000);
	await telemetry.upsertSpan({
		traceId: "busy",
		spanId: "tool-bad",
		parentSpanId: "t2",
		kind: "tool",
		name: "Bash",
		status: "error",
		startedAt: "2026-12-01T10:21:00.000Z",
		source: "transcript",
	});
	await telemetry.upsertSpan({
		traceId: "busy",
		spanId: "sub",
		kind: "subagent",
		name: "Explore",
		startedAt: "2026-12-01T10:22:00.000Z",
		source: "transcript",
	});
	await telemetry.upsertSpan({
		traceId: "busy",
		spanId: "compact",
		kind: "compaction",
		name: "compaction",
		startedAt: "2026-12-01T10:30:00.000Z",
		source: "transcript",
	});
	await telemetry.recomputeTraceTotals("busy");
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
	await busySession(key);
	await telemetry.ensureTrace({
		traceId: "quiet",
		apiKeyId: key,
		project: "me/other",
		gitBranch: null,
		agentType: "codex",
		startedAt: "2026-11-20T09:00:00.000Z",
	});
});

async function list(query: string): Promise<SessionRow[]> {
	const res = await testApp.request(`/telemetry/sessions${query}`, {
		headers: { Authorization: `Bearer ${token}` },
	});
	expect(res.status).toBe(200);
	return res.json();
}

describe("GET /telemetry/sessions", () => {
	test("counts errors, subagents and compactions, and the peak context per turn", async () => {
		const [busy] = await list("?from=2026-11-30");
		expect(busy).toMatchObject({
			trace_id: "busy",
			title: "Fix the flaky login test",
			error_count: 1,
			subagent_count: 1,
			compaction_count: 1,
			context_peak_tokens: 50 + 40_000 + 10,
			last_activity_at: "2026-12-01T10:30:00.000Z",
		});
	});

	test("a session with no spans has zero counts and its start as last activity", async () => {
		const rows = await list("?agent=codex");
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			trace_id: "quiet",
			error_count: 0,
			subagent_count: 0,
			compaction_count: 0,
			context_peak_tokens: 0,
			last_activity_at: "2026-11-20T09:00:00.000Z",
		});
	});

	test("q matches title and project, case-insensitively", async () => {
		expect((await list("?q=FLAKY")).map((r) => r.trace_id)).toEqual(["busy"]);
		expect((await list("?q=other")).map((r) => r.trace_id)).toEqual(["quiet"]);
		expect(await list("?q=nothing-like-this")).toEqual([]);
	});
});
