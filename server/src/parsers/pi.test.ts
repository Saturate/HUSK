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

const SESSION = "019f36bd-cb99-7fa8-aea8-214213eb872c";
const traceId = traceIdForSession(SESSION);
const FILE = `--Users-me-code-app--/2026-07-06T09-23-55-929Z_${SESSION}.jsonl`;
const at = (s: number) => new Date(Date.UTC(2026, 6, 6, 9, 24, s)).toISOString();

// Shapes from real pi 1.3 sessions (content replaced).
const session = [
	{ type: "session", version: 3, id: SESSION, timestamp: at(0), cwd: "/Users/me/code/app" },
	{
		type: "model_change",
		id: "e1",
		parentId: null,
		timestamp: at(0),
		provider: "anthropic",
		modelId: "x",
	},
	{
		type: "message",
		id: "e2",
		parentId: "e1",
		timestamp: at(1),
		message: { role: "user", content: [{ type: "text", text: "list the files" }], timestamp: 1 },
	},
	{
		type: "message",
		id: "e3",
		parentId: "e2",
		timestamp: at(3),
		message: {
			role: "assistant",
			provider: "anthropic",
			model: "claude-opus-5-5",
			responseId: "resp_1",
			content: [
				{ type: "thinking", thinking: "" },
				{ type: "toolCall", id: "tc_1", name: "bash", arguments: { command: "ls -la" } },
			],
			usage: {
				input: 1800,
				output: 21,
				cacheRead: 500,
				cacheWrite: 10,
				reasoning: 0,
				totalTokens: 2331,
				cost: { input: 0.009, output: 0.0005, cacheRead: 0, cacheWrite: 0, total: 0.0095 },
			},
		},
	},
	{
		type: "message",
		id: "e4",
		parentId: "e3",
		timestamp: at(4),
		message: {
			role: "toolResult",
			toolCallId: "tc_1",
			toolName: "bash",
			content: [{ type: "text", text: "a\nb" }],
			isError: true,
			details: {},
		},
	},
	{
		type: "message",
		id: "e5",
		parentId: "e4",
		timestamp: at(6),
		message: {
			role: "assistant",
			model: "claude-opus-5-5",
			content: [{ type: "text", text: "done" }],
			usage: { input: 30, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.0004 } },
		},
	},
	{ type: "compaction", id: "e6", parentId: "e5", timestamp: at(7), summary: "s", tokensBefore: 9 },
];

let testApp: typeof app;
let telemetry: SqliteTelemetryProvider;
let rawDir: string;
let key: string;
const previousRawDir = process.env.HUSK_RAW_DIR;

beforeEach(async () => {
	rawDir = mkdtempSync(join(tmpdir(), "husk-pi-"));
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

function send(lines: unknown[] = session) {
	return testApp.request("/telemetry/ingest/events", {
		method: "POST",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
		body: JSON.stringify({
			host: "laptop",
			events: lines.map((l, i) => ({
				source: "pi",
				file: FILE,
				offset: i * 100,
				project: { cwd: "/Users/me/code/app", git_remote: "me/app", git_branch: null },
				line: JSON.stringify(l),
			})),
		}),
	});
}

describe("pi session parser", () => {
	test("builds a trace with turns, tools, prompt and the provider's cost", async () => {
		expect((await send()).status).toBe(200);

		const trace = await telemetry.getTrace(traceId);
		expect(trace?.agent_type).toBe("pi");
		expect(trace?.project).toBe("me/app");
		expect(trace?.total_turns).toBe(2);
		expect(trace?.total_input_tokens).toBe(1830);
		expect(trace?.total_output_tokens).toBe(26);
		expect(trace?.total_cache_read_tokens).toBe(500);
		expect(trace?.total_cost_usd).toBeCloseTo(0.0099);
		expect(trace?.total_tool_calls).toBe(1);
		expect(trace?.total_tool_failures).toBe(1);

		const spans = await telemetry.getSpansForTrace(traceId);
		const turn = spans.find((s) => s.span_id === deterministicSpanId(traceId, "turn", "resp_1"));
		expect(turn?.model).toBe("claude-opus-5-5");
		const bash = spans.find((s) => s.span_id === deterministicSpanId(traceId, "tool", "tc_1"));
		expect(bash?.name).toBe("tool/bash");
		expect(bash?.input_summary).toBe("ls -la");
		expect(bash?.parent_span_id).toBe(turn?.span_id ?? "missing");
		expect(bash?.ended_at).toBe(at(4));
		expect(spans.filter((s) => s.kind === "prompt").map((s) => s.input_summary)).toEqual([
			"list the files",
		]);
		expect(spans.filter((s) => s.kind === "compaction")).toHaveLength(1);
	});

	test("resending is a no-op", async () => {
		await send();
		const before = await telemetry.getSpansForTrace(traceId);
		await send();
		expect(await telemetry.getSpansForTrace(traceId)).toHaveLength(before.length);
		expect((await telemetry.getTrace(traceId))?.total_cost_usd).toBeCloseTo(0.0099);
	});
});
