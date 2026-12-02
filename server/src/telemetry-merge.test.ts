import { beforeEach, describe, expect, test } from "bun:test";
import { createApiKey, createUser } from "./db.js";
import { deterministicSpanId, traceIdForSession } from "./span-ids.js";
import { SqliteTelemetryProvider } from "./telemetry-sqlite.js";
import { setTelemetryProvider } from "./telemetry.js";
import { createTestApp } from "./test-helpers.js";

let telemetry: SqliteTelemetryProvider;
let apiKeyId: string;
const traceId = traceIdForSession("session-merge-1");
const turnId = deterministicSpanId(traceId, "turn", "req_1");
const toolId = deterministicSpanId(traceId, "tool", "toolu_1");

function setup() {
	createTestApp();
	telemetry = new SqliteTelemetryProvider();
	setTelemetryProvider(telemetry);
	const userId = createUser("mergeuser", "hash", { role: "admin" });
	apiKeyId = createApiKey({
		userId,
		label: "test",
		keyHash: `hash-${crypto.randomUUID()}`,
		keyPrefix: "husk_test",
		expiresAt: null,
	});
}

const transcriptTurn = {
	traceId,
	spanId: turnId,
	kind: "turn" as const,
	name: "turn/1",
	startedAt: "2026-12-01T10:00:00.000Z",
	model: "claude-opus-5-5",
	inputTokens: 100,
	outputTokens: 50,
	inputSummary: "fix the bug",
	source: "transcript" as const,
};

const otelTurn = {
	traceId,
	spanId: turnId,
	kind: "turn" as const,
	name: "api_request",
	startedAt: "2026-12-01T10:00:01.500Z",
	model: "claude-opus-5-5",
	inputTokens: 120,
	outputTokens: 55,
	costUsd: 0.25,
	durationMs: 1500,
	attributes: { effort: "high" },
	source: "otel" as const,
};

describe("span ids", () => {
	test("are stable for the same key and differ by kind", () => {
		expect(deterministicSpanId(traceId, "turn", "req_1")).toBe(turnId);
		expect(deterministicSpanId(traceId, "tool", "req_1")).not.toBe(turnId);
		expect(turnId).toHaveLength(16);
		expect(traceId).toHaveLength(32);
	});
});

describe("merge-safe telemetry writes", () => {
	beforeEach(setup);

	test("ensureTrace creates once and fills missing fields later", async () => {
		await telemetry.ensureTrace({ traceId, apiKeyId, startedAt: "2026-12-01T10:00:00.000Z" });
		await telemetry.ensureTrace({ traceId, apiKeyId, project: "Saturate/HUSK", gitBranch: "main" });
		await telemetry.ensureTrace({ traceId, apiKeyId, project: "other" });

		const trace = await telemetry.getTrace(traceId);
		expect(trace?.project).toBe("Saturate/HUSK");
		expect(trace?.git_branch).toBe("main");
		expect(trace?.started_at).toBe("2026-12-01T10:00:00.000Z");
	});

	test("ensureTrace moves started_at earlier, never later", async () => {
		await telemetry.ensureTrace({ traceId, apiKeyId, startedAt: "2026-12-01T10:05:00.000Z" });
		await telemetry.ensureTrace({ traceId, apiKeyId, startedAt: "2026-12-01T10:00:00.000Z" });
		await telemetry.ensureTrace({ traceId, apiKeyId, startedAt: "2026-12-01T11:00:00.000Z" });
		expect((await telemetry.getTrace(traceId))?.started_at).toBe("2026-12-01T10:00:00.000Z");
	});

	test("the same span from two sources becomes one row with source precedence", async () => {
		await telemetry.ensureTrace({ traceId, apiKeyId });
		await telemetry.upsertSpan(transcriptTurn);
		await telemetry.upsertSpan(otelTurn);

		const spans = await telemetry.getSpansForTrace(traceId);
		expect(spans).toHaveLength(1);
		const span = spans[0];
		expect(span?.input_tokens).toBe(120);
		expect(span?.cost_usd).toBe(0.25);
		expect(span?.duration_ms).toBe(1500);
		expect(span?.name).toBe("turn/1");
		expect(span?.started_at).toBe("2026-12-01T10:00:00.000Z");
		expect(span?.input_summary).toBe("fix the bug");
		const attrs = JSON.parse(span?.attributes ?? "{}");
		expect(attrs.sources).toEqual(["transcript", "otel"]);
		expect(attrs.effort).toBe("high");
	});

	test("arrival order does not change the result", async () => {
		await telemetry.ensureTrace({ traceId, apiKeyId });
		await telemetry.upsertSpan(otelTurn);
		await telemetry.upsertSpan(transcriptTurn);

		const [span] = await telemetry.getSpansForTrace(traceId);
		expect(span?.input_tokens).toBe(120);
		expect(span?.cost_usd).toBe(0.25);
		expect(span?.name).toBe("turn/1");
		expect(span?.started_at).toBe("2026-12-01T10:00:00.000Z");
		expect(span?.input_summary).toBe("fix the bug");
	});

	test("replaying a source is a no-op", async () => {
		await telemetry.ensureTrace({ traceId, apiKeyId });
		await telemetry.upsertSpan(otelTurn);
		await telemetry.upsertSpan(otelTurn);
		const spans = await telemetry.getSpansForTrace(traceId);
		expect(spans).toHaveLength(1);
		expect(JSON.parse(spans[0]?.attributes ?? "{}").sources).toEqual(["otel"]);
	});

	test("missing attributes from a later source keep earlier values", async () => {
		await telemetry.ensureTrace({ traceId, apiKeyId });
		const base = {
			traceId,
			spanId: toolId,
			kind: "tool" as const,
			name: "tool/Bash",
			startedAt: "2026-12-01T10:00:02.000Z",
			source: "otel" as const,
		};
		await telemetry.upsertSpan({ ...base, attributes: { decision: "accept" } });
		await telemetry.upsertSpan({ ...base, attributes: { decision: undefined, error: null } });
		const [span] = await telemetry.getSpansForTrace(traceId);
		expect(JSON.parse(span?.attributes ?? "{}").decision).toBe("accept");
	});

	test("timestamps widen to the earliest start and latest end", async () => {
		await telemetry.ensureTrace({ traceId, apiKeyId });
		const base = {
			traceId,
			spanId: toolId,
			kind: "tool" as const,
			name: "tool/Bash",
			source: "transcript" as const,
		};
		await telemetry.upsertSpan({ ...base, startedAt: "2026-12-01T10:00:02.000Z" });
		await telemetry.upsertSpan({
			...base,
			startedAt: "2026-12-01T10:00:05.000Z",
			endedAt: "2026-12-01T10:00:05.000Z",
		});
		await telemetry.upsertSpan({
			...base,
			source: "otel",
			startedAt: "2026-12-01T10:00:03.000Z",
			endedAt: "2026-12-01T10:00:04.000Z",
		});
		const [span] = await telemetry.getSpansForTrace(traceId);
		expect(span?.started_at).toBe("2026-12-01T10:00:02.000Z");
		expect(span?.ended_at).toBe("2026-12-01T10:00:05.000Z");
	});

	test("a placeholder name is replaced by a real one from any source", async () => {
		await telemetry.ensureTrace({ traceId, apiKeyId });
		const base = {
			traceId,
			spanId: toolId,
			kind: "tool" as const,
			startedAt: "2026-12-01T10:00:02.000Z",
		};
		await telemetry.upsertSpan({ ...base, name: "tool", source: "transcript" });
		await telemetry.upsertSpan({ ...base, name: "tool/Bash", source: "otel" });
		await telemetry.upsertSpan({ ...base, name: "tool", source: "transcript" });
		const [span] = await telemetry.getSpansForTrace(traceId);
		expect(span?.name).toBe("tool/Bash");
	});

	test("an error from any source sticks", async () => {
		await telemetry.ensureTrace({ traceId, apiKeyId });
		const tool = {
			traceId,
			spanId: toolId,
			kind: "tool" as const,
			name: "tool/Bash",
			startedAt: "2026-12-01T10:00:02.000Z",
			toolName: "Bash",
		};
		await telemetry.upsertSpan({ ...tool, source: "transcript", status: "error" });
		await telemetry.upsertSpan({ ...tool, source: "otel", status: "ok" });
		const [span] = await telemetry.getSpansForTrace(traceId);
		expect(span?.status).toBe("error");
	});

	test("recomputeTraceTotals ignores pre-merge duplicates of the same request or tool call", async () => {
		await telemetry.ensureTrace({ traceId, apiKeyId });
		// Rows written before deterministic IDs: random span_id, request_id/tool_use_id in attributes.
		await telemetry.createSpan({
			traceId,
			spanId: "legacy0000000001",
			kind: "turn",
			name: "turn/1",
			startedAt: "2026-12-01T10:00:00.000Z",
			inputTokens: 100,
			outputTokens: 40,
			costUsd: 1,
			attributes: { request_id: "req_1" },
		});
		await telemetry.createSpan({
			traceId,
			spanId: "legacy0000000002",
			kind: "tool",
			name: "tool/Bash",
			startedAt: "2026-12-01T10:00:01.000Z",
			attributes: { tool_use_id: "toolu_1" },
		});
		// A legacy row for a request the merged sources never saw still counts.
		await telemetry.createSpan({
			traceId,
			spanId: "legacy0000000003",
			kind: "turn",
			name: "turn/2",
			startedAt: "2026-12-01T09:00:00.000Z",
			inputTokens: 7,
			outputTokens: 3,
			costUsd: 0.5,
			attributes: { request_id: "req_old" },
		});
		await telemetry.upsertSpan({ ...transcriptTurn, attributes: { request_id: "req_1" } });
		await telemetry.upsertSpan({ ...otelTurn, attributes: { request_id: "req_1" } });
		await telemetry.upsertSpan({
			traceId,
			spanId: toolId,
			kind: "tool",
			name: "tool/Bash",
			startedAt: "2026-12-01T10:00:02.000Z",
			source: "transcript",
			attributes: { tool_use_id: "toolu_1" },
		});

		await telemetry.recomputeTraceTotals(traceId);
		const trace = await telemetry.getTrace(traceId);
		expect(trace?.total_turns).toBe(2);
		expect(trace?.total_input_tokens).toBe(127);
		expect(trace?.total_cost_usd).toBeCloseTo(0.75);
		expect(trace?.total_tool_calls).toBe(1);
	});

	test("legacy rows with an empty tool_use_id are not collapsed into one", async () => {
		await telemetry.ensureTrace({ traceId, apiKeyId });
		for (const n of [1, 2, 3]) {
			await telemetry.createSpan({
				traceId,
				spanId: `legacyempty00000${n}`,
				kind: "tool",
				name: "tool/Bash",
				startedAt: `2026-12-01T10:00:0${n}.000Z`,
				attributes: { tool_use_id: "" },
			});
		}
		await telemetry.recomputeTraceTotals(traceId);
		expect((await telemetry.getTrace(traceId))?.total_tool_calls).toBe(3);
	});

	test("recomputeTraceTotals derives totals from spans and is idempotent", async () => {
		await telemetry.ensureTrace({ traceId, apiKeyId });
		await telemetry.upsertSpan(transcriptTurn);
		await telemetry.upsertSpan(otelTurn);
		await telemetry.upsertSpan({
			...transcriptTurn,
			spanId: deterministicSpanId(traceId, "turn", "req_2"),
			name: "turn/2",
			startedAt: "2026-12-01T10:01:00.000Z",
			model: "claude-sonnet-5-5",
			inputTokens: 10,
			outputTokens: 5,
			costUsd: 0.01,
		});
		await telemetry.upsertSpan({
			traceId,
			spanId: toolId,
			kind: "tool",
			name: "tool/Bash",
			startedAt: "2026-12-01T10:00:02.000Z",
			toolName: "Bash",
			source: "transcript",
			status: "error",
		});

		await telemetry.recomputeTraceTotals(traceId);
		await telemetry.recomputeTraceTotals(traceId);

		const trace = await telemetry.getTrace(traceId);
		expect(trace?.total_turns).toBe(2);
		expect(trace?.total_input_tokens).toBe(130);
		expect(trace?.total_output_tokens).toBe(60);
		expect(trace?.total_cost_usd).toBeCloseTo(0.26);
		expect(trace?.total_tool_calls).toBe(1);
		expect(trace?.total_tool_failures).toBe(1);
		expect(trace?.model).toBe("claude-sonnet-5-5");
	});
});
