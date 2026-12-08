import { beforeEach, describe, expect, test } from "bun:test";
import type { SessionDetail, SpanRow } from "@husk/contracts";
import type { app } from "./app.js";
import { createApiKey, createUser } from "./db.js";
import { SqliteTelemetryProvider } from "./telemetry-sqlite.js";
import { setTelemetryProvider } from "./telemetry.js";
import { createTestApp, getToken, setupAdmin } from "./test-helpers.js";

let testApp: typeof app;
let telemetry: SqliteTelemetryProvider;
let token: string;

const LONG_INPUT = `grep -rn ${"x".repeat(500)}`;
const LONG_REPLY = `Done. ${"y".repeat(5000)}`;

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
	await telemetry.ensureTrace({
		traceId: "s1",
		apiKeyId: key,
		project: "me/app",
		gitBranch: null,
		agentType: "claude-code",
		startedAt: "2026-12-01T10:00:00.000Z",
	});
	const span = (p: Parameters<SqliteTelemetryProvider["upsertSpan"]>[0]) => telemetry.upsertSpan(p);
	await span({
		traceId: "s1",
		spanId: "note",
		kind: "notification",
		name: "hooks registered",
		startedAt: "2026-12-01T09:59:59.000Z",
		source: "otel",
	});
	await span({
		traceId: "s1",
		spanId: "p1",
		kind: "prompt",
		name: "prompt",
		inputSummary: "Find the bug",
		startedAt: "2026-12-01T10:00:00.000Z",
		source: "transcript",
	});
	await span({
		traceId: "s1",
		spanId: "t1",
		kind: "turn",
		name: "turn",
		startedAt: "2026-12-01T10:00:01.000Z",
		inputTokens: 10,
		source: "transcript",
	});
	await span({
		traceId: "s1",
		spanId: "tool1",
		parentSpanId: "t1",
		kind: "tool",
		name: "tool/Bash",
		toolName: "Bash",
		inputSummary: LONG_INPUT,
		outputSummary: "match at line 3",
		startedAt: "2026-12-01T10:00:02.000Z",
		source: "transcript",
	});
	await span({
		traceId: "s1",
		spanId: "r1",
		parentSpanId: "t1",
		kind: "reply",
		name: "reply",
		outputSummary: LONG_REPLY,
		startedAt: "2026-12-01T10:00:03.000Z",
		source: "transcript",
	});
	const other = createUser("other", null, { role: "user" });
	const otherKey = createApiKey({
		userId: other,
		label: "o",
		keyHash: "h2",
		keyPrefix: "husk_o",
		expiresAt: null,
	});
	await telemetry.ensureTrace({
		traceId: "theirs",
		apiKeyId: otherKey,
		project: "them/app",
		gitBranch: null,
		agentType: "codex",
		startedAt: "2026-12-01T10:00:00.000Z",
	});
});

async function get(path: string) {
	return testApp.request(path, { headers: { Authorization: `Bearer ${token}` } });
}

describe("GET /telemetry/sessions/:traceId/events", () => {
	test("returns ordered events with full prompt and reply text and short tool input", async () => {
		const res = await get("/telemetry/sessions/s1/events");
		expect(res.status).toBe(200);
		const body: SessionDetail = await res.json();
		expect(body.session).toMatchObject({ trace_id: "s1", context_peak_tokens: 10 });
		expect(body.notification_count).toBe(1);
		expect(body.events.map((e) => e.span_id)).toEqual(["p1", "t1", "tool1", "r1"]);
		const [prompt, , tool, reply] = body.events;
		expect(prompt?.text).toBe("Find the bug");
		expect(reply?.text).toBe(LONG_REPLY);
		expect(tool?.text).toBeNull();
		expect(tool?.input_preview).toBe(LONG_INPUT.slice(0, 200));
		expect(tool?.has_output).toBe(true);
		expect(prompt?.has_output).toBe(false);
	});

	test("hides sessions of other users and unknown ids", async () => {
		expect((await get("/telemetry/sessions/missing/events")).status).toBe(404);
		expect((await get("/telemetry/sessions/theirs/events")).status).toBe(404);
	});
});

describe("GET /telemetry/sessions/:traceId/spans/:spanId", () => {
	test("returns one span in full", async () => {
		const res = await get("/telemetry/sessions/s1/spans/tool1");
		expect(res.status).toBe(200);
		const span: SpanRow = await res.json();
		expect(span.input_summary).toBe(LONG_INPUT);
		expect(span.output_summary).toBe("match at line 3");
	});

	test("404 for a span of another session", async () => {
		expect((await get("/telemetry/sessions/s1/spans/nope")).status).toBe(404);
	});
});
