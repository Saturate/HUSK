import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { app } from "../app.js";
import { createApiKey, createUser } from "../db.js";
import { deterministicSpanId, traceIdForSession } from "../span-ids.js";
import { SqliteTelemetryProvider } from "../telemetry-sqlite.js";
import { setTelemetryProvider } from "../telemetry.js";
import { createTestApp } from "../test-helpers.js";

const SESSION = "ses_dd8ced96cffeTKPGGJAsAQx0mc";
const traceId = traceIdForSession(SESSION);
const T = 1795953976000;

// Shapes from real opencode 2.3 session_message rows (content replaced).
const rows = [
	{
		id: "msg_u1",
		type: "user",
		seq: 0,
		time_created: T,
		data: { text: "run the tests", time: {} },
	},
	{
		id: "msg_a1",
		type: "assistant",
		seq: 1,
		time_created: T + 100,
		data: {
			agent: "build",
			model: { id: "qwen3.8-27b", providerID: "llamacpp", variant: "medium" },
			time: { created: T + 100, firstToken: T + 400, completed: T + 5000 },
			tokens: { input: 57, output: 348, reasoning: 0, cache: { read: 15516, write: 0 } },
			cost: 0.012,
			finish: "tool-calls",
			content: [
				{ type: "reasoning", text: "" },
				{
					type: "tool",
					id: "call_1",
					name: "bash",
					state: { status: "completed", input: { command: "bun test" }, output: "ok" },
					time: { created: T + 1000, completed: T + 4000 },
				},
				{
					type: "tool",
					id: "call_2",
					name: "read",
					state: { status: "error", input: { filePath: "/x.ts" } },
					time: { created: T + 4100, completed: T + 4200 },
				},
			],
		},
	},
	{ id: "msg_c1", type: "compaction", seq: 2, time_created: T + 6000, data: {} },
	{
		id: "msg_a2",
		type: "assistant",
		seq: 3,
		time_created: T + 7000,
		data: {
			model: { id: "qwen3.8-27b" },
			time: { created: T + 7000 },
			tokens: { input: 9, output: 9 },
		},
	},
	{ id: "msg_i1", type: "idle", seq: 4, time_created: T + 8000, data: {} },
];

let testApp: typeof app;
let telemetry: SqliteTelemetryProvider;
let rawDir: string;
let key: string;
const previousRawDir = process.env.HUSK_RAW_DIR;

beforeEach(async () => {
	rawDir = mkdtempSync(join(tmpdir(), "husk-opencode-"));
	process.env.HUSK_RAW_DIR = rawDir;
	testApp = createTestApp();
	telemetry = new SqliteTelemetryProvider();
	setTelemetryProvider(telemetry);
	key = `husk_${crypto.randomUUID().replaceAll("-", "")}`;
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
	createApiKey({
		userId: createUser("u", "x"),
		label: "collector",
		keyHash: Buffer.from(digest).toString("hex"),
		keyPrefix: key.slice(0, 12),
		expiresAt: null,
	});
});

afterEach(() => {
	rmSync(rawDir, { recursive: true, force: true });
	if (previousRawDir === undefined) Reflect.deleteProperty(process.env, "HUSK_RAW_DIR");
	else process.env.HUSK_RAW_DIR = previousRawDir;
});

function send() {
	return testApp.request("/telemetry/ingest/events", {
		method: "POST",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
		body: JSON.stringify({
			host: "laptop",
			events: rows.map((r) => ({
				source: "opencode",
				file: `opencode.db#${SESSION}`,
				offset: r.seq,
				project: { cwd: "/Users/me/code/app", git_remote: "me/app" },
				line: JSON.stringify({ session_id: SESSION, time_updated: r.time_created, ...r }),
			})),
		}),
	});
}

describe("opencode session parser", () => {
	test("turns, tools, prompt and compaction from session_message rows", async () => {
		expect((await send()).status).toBe(200);

		const trace = await telemetry.getTrace(traceId);
		expect(trace?.agent_type).toBe("opencode");
		expect(trace?.project).toBe("me/app");
		expect(trace?.total_turns).toBe(2);
		// The unfinished reply records no tokens.
		expect(trace?.total_input_tokens).toBe(57);
		expect(trace?.total_cache_read_tokens).toBe(15516);
		expect(trace?.total_cost_usd).toBeCloseTo(0.012);
		expect(trace?.total_tool_calls).toBe(2);
		expect(trace?.total_tool_failures).toBe(1);

		const spans = await telemetry.getSpansForTrace(traceId);
		const turn = spans.find((s) => s.span_id === deterministicSpanId(traceId, "turn", "msg_a1"));
		expect(turn?.model).toBe("qwen3.8-27b");
		expect(turn?.started_at).toBe(new Date(T + 100).toISOString());
		expect(turn?.ended_at).toBe(new Date(T + 5000).toISOString());
		const bash = spans.find((s) => s.span_id === deterministicSpanId(traceId, "tool", "call_1"));
		expect(bash?.input_summary).toBe("bun test");
		expect(bash?.parent_span_id).toBe(turn?.span_id ?? "missing");
		expect(bash?.ended_at).toBe(new Date(T + 4000).toISOString());
		expect(spans.find((s) => s.kind === "prompt")?.input_summary).toBe("run the tests");
		expect(spans.filter((s) => s.kind === "compaction")).toHaveLength(1);
	});

	test("resending changes nothing", async () => {
		await send();
		const before = await telemetry.getSpansForTrace(traceId);
		await send();
		expect(await telemetry.getSpansForTrace(traceId)).toHaveLength(before.length);
	});
});
