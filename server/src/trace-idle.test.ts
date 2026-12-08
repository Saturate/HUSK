import { beforeEach, describe, expect, test } from "bun:test";
import { createApiKey, createUser } from "./db.js";
import { SqliteTelemetryProvider } from "./telemetry-sqlite.js";
import { TRACE_IDLE_MS } from "./telemetry.js";
import { createTestApp } from "./test-helpers.js";

let telemetry: SqliteTelemetryProvider;
let apiKeyId: string;

beforeEach(() => {
	createTestApp();
	telemetry = new SqliteTelemetryProvider();
	apiKeyId = createApiKey({
		userId: createUser("u", "x"),
		label: "k",
		keyHash: "h",
		keyPrefix: "husk_x",
		expiresAt: null,
	});
});

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

async function traceWithTurn(traceId: string, startedMsAgo: number, endedMsAgo: number | null) {
	await telemetry.ensureTrace({
		traceId,
		apiKeyId,
		project: null,
		gitBranch: null,
		agentType: "claude-code",
		startedAt: iso(startedMsAgo),
	});
	await telemetry.upsertSpan({
		traceId,
		spanId: `${traceId}-turn`,
		kind: "turn",
		name: "turn",
		startedAt: iso(startedMsAgo),
		endedAt: endedMsAgo === null ? null : iso(endedMsAgo),
		source: "transcript",
	});
	await telemetry.recomputeTraceTotals(traceId);
}

describe("trace status follows activity", () => {
	test("a session quiet for longer than the idle window is ended at its last activity", async () => {
		await traceWithTurn("old", TRACE_IDLE_MS * 3, TRACE_IDLE_MS * 2);
		const trace = await telemetry.getTrace("old");
		expect(trace?.status).toBe("ended");
		const [turn] = await telemetry.getSpansForTrace("old");
		expect(trace?.ended_at).toBe(turn?.ended_at ?? "missing");
	});

	test("a session with recent activity stays active", async () => {
		await traceWithTurn("live", 60_000, 1_000);
		const trace = await telemetry.getTrace("live");
		expect(trace?.status).toBe("active");
		expect(trace?.ended_at).toBeNull();
	});

	test("the sweep ends sessions that went quiet since their last ingest", async () => {
		await traceWithTurn("live", 60_000, 1_000);
		expect(await telemetry.endIdleTraces(new Date(Date.now() + TRACE_IDLE_MS).toISOString())).toBe(
			1,
		);
		expect((await telemetry.getTrace("live"))?.status).toBe("ended");
		expect(await telemetry.endIdleTraces(new Date().toISOString())).toBe(0);
	});

	test("new activity reopens an ended session", async () => {
		await traceWithTurn("resumed", TRACE_IDLE_MS * 3, TRACE_IDLE_MS * 2);
		await telemetry.upsertSpan({
			traceId: "resumed",
			spanId: "resumed-turn-2",
			kind: "turn",
			name: "turn",
			startedAt: iso(5_000),
			source: "transcript",
		});
		await telemetry.recomputeTraceTotals("resumed");
		expect((await telemetry.getTrace("resumed"))?.status).toBe("active");
	});
});
