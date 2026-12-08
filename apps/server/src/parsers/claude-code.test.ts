import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProtobufLogsSerializer } from "@opentelemetry/otlp-transformer";
import type { app } from "../app.js";
import { createApiKey, createUser } from "../db.js";
import { deterministicSpanId, traceIdForSession } from "../span-ids.js";
import { SqliteTelemetryProvider } from "../telemetry-sqlite.js";
import { type SpanRow, setTelemetryProvider } from "../telemetry.js";
import { createTestApp } from "../test-helpers.js";

const SESSION = "0b8f6a52-claude-session";
const traceId = traceIdForSession(SESSION);
const MODEL = "claude-opus-5-5";
const usage = (input: number, output: number) => ({
	input_tokens: input,
	output_tokens: output,
	cache_read_input_tokens: 1000,
	cache_creation_input_tokens: 10,
});
const base = (ts: string, extra: Record<string, unknown>) => ({
	sessionId: SESSION,
	cwd: "/Users/me/code/app",
	gitBranch: "main",
	version: "2.5.0",
	uuid: crypto.randomUUID(),
	timestamp: ts,
	isSidechain: false,
	...extra,
});

// Shapes taken from real ~/.claude/projects transcripts (content replaced).
const transcript = [
	base("2025-12-01T10:00:00.000Z", {
		type: "user",
		promptId: "p1",
		message: { role: "user", content: "list the files" },
	}),
	base("2025-12-01T10:00:02.000Z", {
		type: "assistant",
		requestId: "req_1",
		message: {
			id: "msg_1",
			model: MODEL,
			content: [{ type: "thinking", thinking: "" }],
			usage: usage(120, 55),
		},
	}),
	base("2025-12-01T10:00:03.000Z", {
		type: "assistant",
		requestId: "req_1",
		message: {
			id: "msg_1",
			model: MODEL,
			content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls -la" } }],
			usage: usage(120, 55),
		},
	}),
	base("2025-12-01T10:00:05.000Z", {
		type: "user",
		message: {
			role: "user",
			content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "a\nb" }],
		},
	}),
	base("2025-12-01T10:00:06.000Z", {
		type: "assistant",
		requestId: "req_2",
		message: {
			id: "msg_2",
			model: MODEL,
			content: [{ type: "tool_use", id: "toolu_2", name: "Read", input: { file_path: "/x.ts" } }],
			usage: usage(10, 5),
		},
	}),
	base("2025-12-01T10:00:07.000Z", {
		type: "user",
		message: {
			role: "user",
			content: [{ type: "tool_result", tool_use_id: "toolu_2", is_error: true, content: "ENOENT" }],
		},
	}),
	base("2025-12-01T10:00:08.000Z", {
		type: "assistant",
		requestId: "req_synthetic",
		message: {
			model: "<synthetic>",
			content: [{ type: "text", text: "API Error" }],
			usage: usage(0, 0),
		},
	}),
	base("2025-12-01T10:00:09.000Z", { type: "system", subtype: "compact_boundary" }),
	base("2025-12-01T10:00:10.000Z", { type: "attachment", attachment: { kind: "unknown" } }),
	base("2025-12-01T10:00:11.000Z", {
		type: "user",
		isSidechain: true,
		agentId: "a1",
		message: { role: "user", content: "explore the repo" },
	}),
	base("2025-12-01T10:00:15.000Z", {
		type: "assistant",
		isSidechain: true,
		agentId: "a1",
		requestId: "req_3",
		message: {
			id: "msg_3",
			model: "claude-haiku-5-5",
			content: [{ type: "text", text: "done" }],
			usage: usage(7, 3),
		},
	}),
	"{not json",
];

const events = transcript.map((line, i) => ({
	source: "claude-code",
	file: `projects/-Users-me-code-app/${SESSION}.jsonl`,
	offset: i * 1000,
	project: { cwd: "/Users/me/code/app", git_remote: "me/app", git_branch: "main" },
	line: typeof line === "string" ? line : JSON.stringify(line),
}));

let testApp: typeof app;
let telemetry: SqliteTelemetryProvider;
let rawDir: string;
let key: string;
const previousRawDir = process.env.HUSK_RAW_DIR;

async function makeKey(userId: string): Promise<string> {
	const raw = `husk_${crypto.randomUUID().replaceAll("-", "")}`;
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
	createApiKey({
		userId,
		label: "collector",
		keyHash: Buffer.from(digest).toString("hex"),
		keyPrefix: raw.slice(0, 12),
		expiresAt: null,
	});
	return raw;
}

async function reset() {
	if (rawDir) rmSync(rawDir, { recursive: true, force: true });
	rawDir = mkdtempSync(join(tmpdir(), "husk-cc-"));
	process.env.HUSK_RAW_DIR = rawDir;
	testApp = createTestApp();
	telemetry = new SqliteTelemetryProvider();
	setTelemetryProvider(telemetry);
	key = await makeKey(createUser("alice", "hash"));
}

function sendTranscript(apiKey = key) {
	return testApp.request("/telemetry/ingest/events", {
		method: "POST",
		headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
		body: JSON.stringify({ host: "laptop", events }),
	});
}

const resourceAttributes = { "service.name": "claude-code" };
const resource = {
	attributes: resourceAttributes,
	asyncAttributesPending: false,
	getRawAttributes: () => Object.entries(resourceAttributes),
	merge: () => resource,
};
const otelRecord = (
	seconds: number,
	body: string,
	attributes: Record<string, string | number>,
) => ({
	hrTime: [seconds, 0] as [number, number],
	hrTimeObserved: [seconds, 0] as [number, number],
	resource,
	instrumentationScope: { name: "com.anthropic.claude_code.events" },
	attributes: { "session.id": SESSION, ...attributes },
	body,
	droppedAttributesCount: 0,
});

function sendOtel() {
	const t = Date.parse("2025-12-01T10:00:00.000Z") / 1000;
	const bytes = ProtobufLogsSerializer.serializeRequest([
		otelRecord(t + 3, "claude_code.api_request", {
			request_id: "req_1",
			model: MODEL,
			input_tokens: 120,
			output_tokens: 55,
			cache_read_tokens: 1000,
			cache_creation_tokens: 10,
			cost_usd: 0.31,
			duration_ms: 2500,
		}),
		otelRecord(t + 5, "claude_code.tool_result", {
			tool_use_id: "toolu_1",
			tool_name: "Bash",
			success: "true",
			duration_ms: 1800,
		}),
	]);
	if (!bytes) throw new Error("serializer returned nothing");
	return testApp.request("/v1/logs", {
		method: "POST",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/x-protobuf" },
		body: bytes.slice(),
	});
}

function comparable(spans: SpanRow[]) {
	return spans
		.map(({ id, attributes, ...rest }) => {
			const attrs: Record<string, unknown> = JSON.parse(attributes ?? "{}");
			const sources = Array.isArray(attrs.sources) ? [...attrs.sources].sort() : [];
			return { ...rest, attributes: { ...attrs, sources } };
		})
		.sort((a, b) => a.span_id.localeCompare(b.span_id));
}

beforeEach(reset);
afterEach(() => {
	rmSync(rawDir, { recursive: true, force: true });
	if (previousRawDir === undefined) Reflect.deleteProperty(process.env, "HUSK_RAW_DIR");
	else process.env.HUSK_RAW_DIR = previousRawDir;
});

describe("Claude Code transcript parser", () => {
	test("builds one trace with turns, tools, prompt, subagent and compaction", async () => {
		const res = await sendTranscript();
		expect(res.status).toBe(200);

		const trace = await telemetry.getTrace(traceId);
		expect(trace?.project).toBe("me/app");
		expect(trace?.git_branch).toBe("main");
		expect(trace?.agent_type).toBe("claude-code");
		expect(trace?.started_at).toBe("2025-12-01T10:00:00.000Z");
		expect(trace?.total_turns).toBe(3);
		expect(trace?.total_input_tokens).toBe(137);
		expect(trace?.total_output_tokens).toBe(63);
		expect(trace?.total_tool_calls).toBe(2);
		expect(trace?.total_tool_failures).toBe(1);
		expect(trace?.total_cost_usd).toBeGreaterThan(0);

		const spans = await telemetry.getSpansForTrace(traceId);
		const byId = new Map(spans.map((s) => [s.span_id, s]));
		const turn1 = byId.get(deterministicSpanId(traceId, "turn", "req_1"));
		expect(turn1?.started_at).toBe("2025-12-01T10:00:02.000Z");
		expect(turn1?.ended_at).toBe("2025-12-01T10:00:03.000Z");

		const bash = byId.get(deterministicSpanId(traceId, "tool", "toolu_1"));
		expect(bash?.name).toBe("tool/Bash");
		expect(bash?.input_summary).toBe("ls -la");
		expect(bash?.parent_span_id).toBe(turn1?.span_id ?? "missing");
		expect(bash?.ended_at).toBe("2025-12-01T10:00:05.000Z");
		expect(bash?.status).toBe("ok");
		expect(byId.get(deterministicSpanId(traceId, "tool", "toolu_2"))?.status).toBe("error");

		const prompt = byId.get(deterministicSpanId(traceId, "prompt", "p1"));
		expect(prompt?.input_summary).toBe("list the files");

		const subagentId = deterministicSpanId(traceId, "subagent", "a1");
		expect(byId.get(subagentId)?.input_summary).toBe("explore the repo");
		expect(byId.get(deterministicSpanId(traceId, "turn", "req_3"))?.parent_span_id).toBe(
			subagentId,
		);

		expect(spans.filter((s) => s.kind === "compaction")).toHaveLength(1);
		expect(
			spans.some((s) => s.span_id === deterministicSpanId(traceId, "turn", "req_synthetic")),
		).toBe(false);
	});

	test("resending the batch changes nothing", async () => {
		await sendTranscript();
		const before = comparable(await telemetry.getSpansForTrace(traceId));
		const res = await sendTranscript();
		expect(await res.json()).toMatchObject({ accepted: 0 });
		expect(comparable(await telemetry.getSpansForTrace(traceId))).toEqual(before);
	});

	test("transcript and OTel merge to the same result in either order", async () => {
		await sendTranscript();
		await sendOtel();
		const transcriptFirst = comparable(await telemetry.getSpansForTrace(traceId));
		const totalsA = await telemetry.getTrace(traceId);

		await reset();
		await sendOtel();
		await sendTranscript();
		const otelFirst = comparable(await telemetry.getSpansForTrace(traceId));
		const totalsB = await telemetry.getTrace(traceId);

		expect(otelFirst).toEqual(transcriptFirst);
		expect(totalsB?.total_turns).toBe(totalsA?.total_turns ?? -1);
		expect(totalsB?.total_cost_usd).toBe(totalsA?.total_cost_usd ?? -1);
		expect(totalsA?.total_turns).toBe(3);

		const turn1 = transcriptFirst.find(
			(s) => s.span_id === deterministicSpanId(traceId, "turn", "req_1"),
		);
		expect(turn1?.cost_usd).toBe(0.31);
		expect(turn1?.duration_ms).toBe(2500);
		expect(turn1?.attributes.sources).toEqual(["otel", "transcript"]);
		const bash = transcriptFirst.find(
			(s) => s.span_id === deterministicSpanId(traceId, "tool", "toolu_1"),
		);
		expect(bash?.duration_ms).toBe(1800);
		expect(bash?.input_summary).toBe("ls -la");
	});

	test("a line the database rejects does not fail the batch", async () => {
		// Postgres refuses values SQLite stores (timestamps, BIGINT); simulate that.
		const real = telemetry;
		const picky = Object.assign(Object.create(real), {
			upsertSpan: async (...args: Parameters<SqliteTelemetryProvider["upsertSpan"]>) => {
				if (args[0].attributes?.request_id === "req_2") throw new Error("invalid input syntax");
				return real.upsertSpan(...args);
			},
		});
		setTelemetryProvider(picky);
		const res = await sendTranscript();
		expect(res.status).toBe(200);
		const spans = await real.getSpansForTrace(traceId);
		expect(spans.some((s) => s.span_id === deterministicSpanId(traceId, "turn", "req_1"))).toBe(
			true,
		);
		expect(spans.some((s) => s.span_id === deterministicSpanId(traceId, "turn", "req_3"))).toBe(
			true,
		);
	});

	test("malformed timestamps and token counts are skipped, not stored", async () => {
		const bad = [
			base("n/a", { type: "user", promptId: "pX", message: { role: "user", content: "x" } }),
			base("2025-12-01T11:00:00.000Z", {
				type: "assistant",
				requestId: "req_frac",
				message: {
					id: "m",
					model: MODEL,
					content: [],
					usage: { input_tokens: 1.5, output_tokens: -3 },
				},
			}),
		];
		const res = await testApp.request("/telemetry/ingest/events", {
			method: "POST",
			headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				host: "laptop",
				events: bad.map((line, i) => ({
					source: "claude-code",
					file: "projects/x/bad.jsonl",
					offset: i,
					line: JSON.stringify(line),
				})),
			}),
		});
		expect(res.status).toBe(200);
		const spans = await telemetry.getSpansForTrace(traceId);
		expect(spans.some((s) => s.kind === "prompt")).toBe(false);
		const turn = spans.find((s) => s.span_id === deterministicSpanId(traceId, "turn", "req_frac"));
		expect(turn?.input_tokens).toBe(0);
		expect(turn?.output_tokens).toBe(0);
	});

	test("another user cannot add to a trace they don't own", async () => {
		await sendTranscript();
		const before = await telemetry.getTrace(traceId);
		const other = await makeKey(createUser("mallory", "hash"));
		await sendTranscript(other);
		expect(await telemetry.getTrace(traceId)).toEqual(before);
	});
});

describe("session content for the chat and list views", () => {
	function sendLines(lines: unknown[], firstOffset = 0) {
		return testApp.request("/telemetry/ingest/events", {
			method: "POST",
			headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				host: "laptop",
				events: lines.map((line, i) => ({
					source: "claude-code",
					file: `projects/-Users-me-code-app/${SESSION}.jsonl`,
					offset: (firstOffset + i) * 1000,
					project: { cwd: "/Users/me/code/app", git_remote: "me/app" },
					line: JSON.stringify(line),
				})),
			}),
		});
	}

	const prompt = base("2025-12-02T09:00:00.000Z", {
		type: "user",
		promptId: "p9",
		message: { role: "user", content: "why does the login test fail?" },
	});
	const thinking = base("2025-12-02T09:00:01.000Z", {
		type: "assistant",
		requestId: "req_9",
		message: {
			id: "m9",
			model: MODEL,
			content: [{ type: "thinking", thinking: "hmm" }],
			usage: usage(1, 1),
		},
	});
	const reply = base("2025-12-02T09:00:02.000Z", {
		type: "assistant",
		requestId: "req_9",
		message: {
			id: "m9",
			model: MODEL,
			content: [{ type: "text", text: "Let me run it." }],
			usage: usage(1, 1),
		},
	});
	const call = base("2025-12-02T09:00:03.000Z", {
		type: "assistant",
		requestId: "req_9",
		message: {
			id: "m9",
			model: MODEL,
			content: [
				{ type: "tool_use", id: "toolu_9", name: "Bash", input: { command: "bun test login" } },
			],
			usage: usage(1, 1),
		},
	});
	const result = base("2025-12-02T09:00:05.000Z", {
		type: "user",
		message: {
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "toolu_9",
					is_error: true,
					content: [{ type: "text", text: "1 fail: expected 200, got 401" }],
				},
			],
		},
	});

	test("reply text becomes reply spans under the turn; thinking does not", async () => {
		await sendLines([prompt, thinking, reply, call, result]);
		const spans = await telemetry.getSpansForTrace(traceId);
		const turnId = deterministicSpanId(traceId, "turn", "req_9");
		const replies = spans.filter((s) => s.kind === "reply");
		expect(replies.map((s) => s.output_summary)).toEqual(["Let me run it."]);
		expect(replies[0]?.parent_span_id).toBe(turnId);
		const tool = spans.find((s) => s.span_id === deterministicSpanId(traceId, "tool", "toolu_9"));
		expect(tool?.output_summary).toBe("1 fail: expected 200, got 401");
		expect(tool?.status).toBe("error");
	});

	test("the first prompt titles the session until the agent names it; a rename wins", async () => {
		await sendLines([prompt]);
		expect((await telemetry.getTrace(traceId))?.title).toBe("why does the login test fail?");

		const later = base("2025-12-02T09:10:00.000Z", {
			type: "user",
			promptId: "p10",
			message: { role: "user", content: "a later prompt" },
		});
		await sendLines(
			[later, { type: "ai-title", sessionId: SESSION, aiTitle: "Fix login test" }],
			1,
		);
		let trace = await telemetry.getTrace(traceId);
		expect([trace?.title, trace?.title_source]).toEqual(["Fix login test", "ai"]);

		await sendLines(
			[
				{ type: "custom-title", sessionId: SESSION, customTitle: "Login flake" },
				{ type: "ai-title", sessionId: SESSION, aiTitle: "Something newer" },
			],
			3,
		);
		trace = await telemetry.getTrace(traceId);
		expect([trace?.title, trace?.title_source]).toEqual(["Login flake", "custom"]);
	});
});
