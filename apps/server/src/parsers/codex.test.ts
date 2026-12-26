import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { app } from "../app.js";
import { createApiKey, createUser, getDb } from "../db.js";
import { deterministicSpanId, traceIdForSession } from "../span-ids.js";
import { SqliteTelemetryProvider } from "../telemetry-sqlite.js";
import { setTelemetryProvider } from "../telemetry.js";
import { createTestApp } from "../test-helpers.js";

const SESSION = "01a232e1-da49-73d1-bc22-cef8857c70fc";
const traceId = traceIdForSession(SESSION);
const FILE = `sessions/2026/12/01/rollout-2026-12-01T19-33-12-${SESSION}.jsonl`;

const at = (s: number) => new Date(Date.UTC(2026, 11, 1, 19, 33, s)).toISOString();
const line = (s: number, type: string, payload: Record<string, unknown>) => ({
	timestamp: at(s),
	type,
	payload,
});

// Shapes from a real Codex CLI 0.172 rollout (content replaced).
const rollout = [
	line(0, "session_meta", {
		id: SESSION,
		session_id: SESSION,
		cwd: "/Users/me/code/app",
		cli_version: "0.172.0",
		git: { branch: "main", repository_url: "https://github.com/me/app.git", commit_hash: "abc" },
	}),
	line(1, "response_item", {
		type: "message",
		role: "developer",
		content: [{ type: "input_text", text: "<permissions>...</permissions>" }],
	}),
	line(1, "response_item", {
		type: "message",
		role: "user",
		content: [{ type: "input_text", text: "<environment_context>cwd</environment_context>" }],
	}),
	line(2, "response_item", {
		type: "message",
		role: "user",
		id: "msg_u1",
		content: [{ type: "input_text", text: "fix the failing test" }],
	}),
	line(2, "turn_context", { turn_id: "t1", cwd: "/Users/me/code/app", model: "gpt-6.2-sol" }),
	line(4, "response_item", {
		type: "function_call",
		id: "fc_1",
		call_id: "call_1",
		name: "shell",
		arguments: JSON.stringify({ command: ["bun", "test"], workdir: "/Users/me/code/app" }),
	}),
	line(6, "response_item", {
		type: "function_call_output",
		call_id: "call_1",
		output: [{ type: "input_text", text: "3 pass" }],
	}),
	line(7, "token_usage_record", {
		thread_id: SESSION,
		session_id: SESSION,
		turn_id: "t1",
		response_id: "resp_1",
		usage: {
			input_tokens: 17303,
			cached_input_tokens: 12416,
			cache_write_input_tokens: 0,
			output_tokens: 135,
			reasoning_output_tokens: 40,
			total_tokens: 17438,
		},
	}),
	line(8, "response_item", {
		type: "custom_tool_call",
		call_id: "call_2",
		name: "apply_patch",
		input: "*** Begin Patch\n*** Update File: a.ts\n",
	}),
	line(9, "response_item", {
		type: "custom_tool_call_output",
		call_id: "call_2",
		output: [{ type: "input_text", text: "Done" }],
	}),
	line(10, "token_usage_record", {
		session_id: SESSION,
		response_id: "resp_2",
		usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 20 },
	}),
	line(11, "event_msg", { type: "task_complete", duration_ms: 11000 }),
	"{broken",
];

let testApp: typeof app;
let telemetry: SqliteTelemetryProvider;
let rawDir: string;
let key: string;
const previousRawDir = process.env.HUSK_RAW_DIR;

beforeEach(async () => {
	rawDir = mkdtempSync(join(tmpdir(), "husk-codex-"));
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

function send(lines = rollout, file = FILE, firstIndex = 0) {
	return testApp.request("/telemetry/ingest/events", {
		method: "POST",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
		body: JSON.stringify({
			host: "laptop",
			events: lines.map((l, i) => ({
				source: "codex",
				file,
				offset: (firstIndex + i) * 100,
				project: { cwd: "/Users/me/code/app", git_remote: "me/app", git_branch: "main" },
				line: typeof l === "string" ? l : JSON.stringify(l),
			})),
		}),
	});
}

describe("Codex rollout parser", () => {
	test("a prompt the Codex plugin wraps in <task> is kept and titles the session", async () => {
		const prompt = "<task>\nFind why the build fails.\nRead-only.\n</task>";
		await send([
			line(1, "response_item", {
				type: "message",
				role: "user",
				content: [{ type: "input_text", text: "<environment_context>cwd</environment_context>" }],
			}),
			line(2, "response_item", {
				type: "message",
				role: "user",
				id: "msg_task",
				content: [{ type: "input_text", text: prompt }],
			}),
		]);

		const prompts = await telemetry.getSpansForTrace(traceId, "prompt");
		expect(prompts.map((p) => p.input_summary)).toEqual([prompt]);
		expect((await telemetry.getTrace(traceId))?.title).toBe("Find why the build fails.");
	});

	test("each tool call nests under the response that made it, across batches", async () => {
		const split = rollout.findIndex(
			(l) => typeof l !== "string" && JSON.stringify(l).includes('"response_id":"resp_2"'),
		);
		await send(rollout.slice(0, split));
		await send(rollout.slice(split), FILE, split);

		const spans = await telemetry.getSpansForTrace(traceId);
		const parentOf = (callId: string) =>
			spans.find((s) => s.span_id === deterministicSpanId(traceId, "tool", callId))?.parent_span_id;
		expect(parentOf("call_1")).toBe(deterministicSpanId(traceId, "turn", "resp_1"));
		expect(parentOf("call_2")).toBe(deterministicSpanId(traceId, "turn", "resp_2"));
	});

	test("scripted runs are recorded, but not subagents that repeat their parent's header", async () => {
		const meta = (id: string, source: unknown) =>
			line(0, "session_meta", { id, originator: "codex_exec", source });
		const child = "01a232e1-0000-73d1-bc22-cef8857c70fc";
		await send([meta(SESSION, "exec")]);
		await send(
			[meta(child, { subagent: { other: "review" } }), meta(SESSION, "exec")],
			`sessions/2026/12/01/rollout-2026-12-01T19-40-00-${child}.jsonl`,
		);
		const runs = getDb().query<{ trace_id: string }, []>("SELECT trace_id FROM codex_runs").all();
		expect(runs).toEqual([{ trace_id: traceId }]);
	});

	test("the model comes from the usage record when its turn_context came in an earlier batch", async () => {
		await send([
			line(7, "token_usage_record", {
				response_id: "resp_1",
				model: "gpt-6.2-sol",
				usage: { input_tokens: 10, output_tokens: 1 },
			}),
		]);
		const [turn] = await telemetry.getSpansForTrace(traceId, "turn");
		expect(turn?.model).toBe("gpt-6.2-sol");
	});

	test("builds a trace with turns, tools and the user's prompt", async () => {
		expect((await send()).status).toBe(200);

		const trace = await telemetry.getTrace(traceId);
		expect(trace?.agent_type).toBe("codex");
		expect(trace?.project).toBe("me/app");
		expect(trace?.git_branch).toBe("main");
		expect(trace?.total_turns).toBe(2);
		// Codex counts cached tokens inside input_tokens; stored separately here.
		expect(trace?.total_input_tokens).toBe(17303 - 12416 + 500);
		expect(trace?.total_cache_read_tokens).toBe(12416);
		expect(trace?.total_output_tokens).toBe(155);
		expect(trace?.total_tool_calls).toBe(2);

		const spans = await telemetry.getSpansForTrace(traceId);
		const turn = spans.find((s) => s.span_id === deterministicSpanId(traceId, "turn", "resp_1"));
		expect(turn?.model).toBe("gpt-6.2-sol");

		const shell = spans.find((s) => s.span_id === deterministicSpanId(traceId, "tool", "call_1"));
		expect(shell?.name).toBe("tool/shell");
		expect(shell?.input_summary).toBe("bun test");
		expect(shell?.started_at).toBe(at(4));
		expect(shell?.ended_at).toBe(at(6));

		const patch = spans.find((s) => s.span_id === deterministicSpanId(traceId, "tool", "call_2"));
		expect(patch?.name).toBe("tool/apply_patch");

		const prompts = spans.filter((s) => s.kind === "prompt");
		expect(prompts.map((p) => p.input_summary)).toEqual(["fix the failing test"]);
	});

	test("resending is a no-op", async () => {
		await send();
		const before = await telemetry.getSpansForTrace(traceId);
		await send();
		expect(await telemetry.getSpansForTrace(traceId)).toHaveLength(before.length);
	});

	test("lines from a file without a session id in its name are skipped", async () => {
		const res = await send(rollout, "sessions/2026/12/01/notes.jsonl");
		expect(res.status).toBe(200);
		expect(await telemetry.getTrace(traceId)).toBeNull();
	});
});
