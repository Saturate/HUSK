import { beforeEach, describe, expect, test } from "bun:test";
import { ProtobufLogsSerializer } from "@opentelemetry/otlp-transformer";
import type { app } from "./app.js";
import { createApiKey, createUser, getDb } from "./db.js";
import { deterministicSpanId, traceIdForSession } from "./span-ids.js";
import { SqliteTelemetryProvider } from "./telemetry-sqlite.js";
import { setTelemetryProvider } from "./telemetry.js";
import { createTestApp } from "./test-helpers.js";

let testApp: typeof app;
let telemetry: SqliteTelemetryProvider;

async function makeKey(userId: string): Promise<{ id: string; raw: string }> {
	const raw = `husk_${crypto.randomUUID().replaceAll("-", "")}`;
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
	const id = createApiKey({
		userId,
		label: "otlp",
		keyHash: Buffer.from(digest).toString("hex"),
		keyPrefix: raw.slice(0, 12),
		expiresAt: null,
	});
	return { id, raw };
}

const resourceAttributes = { "service.name": "claude-code" };
const resource = {
	attributes: resourceAttributes,
	asyncAttributesPending: false,
	getRawAttributes: () => Object.entries(resourceAttributes),
	merge: () => resource,
};
const scope = { name: "com.anthropic.claude_code.events" };

function record(
	body: string,
	seconds: number,
	attributes: Record<string, string | number | boolean>,
) {
	return {
		hrTime: [seconds, 0] as [number, number],
		hrTimeObserved: [seconds, 0] as [number, number],
		resource,
		instrumentationScope: scope,
		attributes,
		body,
		droppedAttributesCount: 0,
	};
}

const SESSION = "6f1c2a9e-session";
const T0 = 1764583200;
const events = [
	record("claude_code.user_prompt", T0, {
		"session.id": SESSION,
		"prompt.id": "p1",
		prompt_length: 12,
		"event.sequence": 1,
	}),
	record("claude_code.api_request", T0 + 3, {
		"session.id": SESSION,
		request_id: "req_1",
		model: "claude-opus-5-5",
		input_tokens: 120,
		output_tokens: 55,
		cache_read_tokens: 1000,
		cache_creation_tokens: 10,
		cost_usd: 0.25,
		duration_ms: 1500,
		"event.sequence": 2,
	}),
	record("claude_code.tool_decision", T0 + 4, {
		"session.id": SESSION,
		tool_use_id: "toolu_1",
		tool_name: "Bash",
		decision: "accept",
		source: "config",
		"event.sequence": 3,
	}),
	record("claude_code.tool_result", T0 + 6, {
		"session.id": SESSION,
		tool_use_id: "toolu_1",
		tool_name: "Bash",
		success: "false",
		duration_ms: 2000,
		"event.sequence": 4,
	}),
];

function protobufBody(): Uint8Array {
	const bytes = ProtobufLogsSerializer.serializeRequest(events);
	if (!bytes) throw new Error("serializer returned nothing");
	return bytes;
}

function jsonBody(): string {
	return JSON.stringify({
		resourceLogs: [
			{
				resource: { attributes: [{ key: "service.name", value: { stringValue: "claude-code" } }] },
				scopeLogs: [
					{
						scope,
						logRecords: events.map((e) => ({
							timeUnixNano: `${e.hrTime[0]}000000000`,
							body: { stringValue: e.body },
							attributes: Object.entries(e.attributes).map(([key, v]) => ({
								key,
								value:
									typeof v === "string"
										? { stringValue: v }
										: typeof v === "boolean"
											? { boolValue: v }
											: Number.isInteger(v)
												? { intValue: v }
												: { doubleValue: v },
							})),
						})),
					},
				],
			},
		],
	});
}

async function postLogs(key: string, body: Uint8Array | string, contentType: string) {
	return testApp.request("/v1/logs", {
		method: "POST",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": contentType },
		// slice() yields a Uint8Array backed by a plain ArrayBuffer, which BodyInit requires.
		body: typeof body === "string" ? body : body.slice(),
	});
}

function varint(n: number): number[] {
	const out: number[] = [];
	let v = n;
	while (v > 0x7f) {
		out.push((v & 0x7f) | 0x80);
		v >>>= 7;
	}
	out.push(v);
	return out;
}

let userA: string;
let keyA: { id: string; raw: string };

beforeEach(async () => {
	testApp = createTestApp();
	telemetry = new SqliteTelemetryProvider();
	setTelemetryProvider(telemetry);
	userA = createUser("alice", "hash", { role: "admin" });
	keyA = await makeKey(userA);
});

const traceId = traceIdForSession(SESSION);

describe("POST /v1/logs", () => {
	test("protobuf events become spans on the caller's trace", async () => {
		const res = await postLogs(keyA.raw, protobufBody(), "application/x-protobuf");
		expect(res.status).toBe(200);

		const trace = await telemetry.getTrace(traceId);
		expect(trace?.api_key_id).toBe(keyA.id);
		expect(trace?.total_turns).toBe(1);
		expect(trace?.total_cost_usd).toBe(0.25);
		expect(trace?.total_input_tokens).toBe(120);
		expect(trace?.total_tool_calls).toBe(1);
		expect(trace?.total_tool_failures).toBe(1);
		expect(trace?.model).toBe("claude-opus-5-5");

		const spans = await telemetry.getSpansForTrace(traceId);
		expect(spans.map((s) => s.kind).sort()).toEqual(["prompt", "tool", "turn"]);
		const tool = spans.find((s) => s.kind === "tool");
		expect(tool?.span_id).toBe(deterministicSpanId(traceId, "tool", "toolu_1"));
		expect(tool?.duration_ms).toBe(2000);
		expect(JSON.parse(tool?.attributes ?? "{}").decision).toBe("accept");
		const turn = spans.find((s) => s.kind === "turn");
		expect(turn?.started_at).toBe("2025-12-01T10:00:01.500Z");
	});

	test("JSON and protobuf encodings produce the same rows", async () => {
		await postLogs(keyA.raw, protobufBody(), "application/x-protobuf");
		const fromProtobuf = (await telemetry.getSpansForTrace(traceId)).map(({ id, ...rest }) => rest);

		testApp = createTestApp();
		telemetry = new SqliteTelemetryProvider();
		setTelemetryProvider(telemetry);
		keyA = await makeKey(createUser("alice", "hash", { role: "admin" }));
		await postLogs(keyA.raw, jsonBody(), "application/json");
		const fromJson = (await telemetry.getSpansForTrace(traceId)).map(({ id, ...rest }) => rest);

		expect(fromJson).toEqual(fromProtobuf);
	});

	test("replaying a batch changes nothing", async () => {
		await postLogs(keyA.raw, protobufBody(), "application/x-protobuf");
		await postLogs(keyA.raw, protobufBody(), "application/x-protobuf");
		expect(await telemetry.getSpansForTrace(traceId)).toHaveLength(3);
		const trace = await telemetry.getTrace(traceId);
		expect(trace?.total_cost_usd).toBe(0.25);
		expect(trace?.total_turns).toBe(1);
	});

	test("another user's key cannot write into an existing trace", async () => {
		await postLogs(keyA.raw, protobufBody(), "application/x-protobuf");
		const keyB = await makeKey(createUser("mallory", "hash"));

		const hostile = ProtobufLogsSerializer.serializeRequest([
			record("claude_code.api_request", T0 + 20, {
				"session.id": SESSION,
				request_id: "req_evil",
				cost_usd: 999,
			}),
		]);
		if (!hostile) throw new Error("serializer returned nothing");
		await postLogs(keyB.raw, hostile, "application/x-protobuf");

		const trace = await telemetry.getTrace(traceId);
		expect(trace?.total_cost_usd).toBe(0.25);
		expect(trace?.api_key_id).toBe(keyA.id);
	});

	test("a second key of the same user can write", async () => {
		await postLogs(keyA.raw, protobufBody(), "application/x-protobuf");
		const keyA2 = await makeKey(userA);
		const more = ProtobufLogsSerializer.serializeRequest([
			record("claude_code.api_request", T0 + 20, {
				"session.id": SESSION,
				request_id: "req_2",
				cost_usd: 0.05,
			}),
		]);
		if (!more) throw new Error("serializer returned nothing");
		await postLogs(keyA2.raw, more, "application/x-protobuf");
		expect((await telemetry.getTrace(traceId))?.total_cost_usd).toBeCloseTo(0.3);
	});

	test("rejects malformed protobuf with 400", async () => {
		const res = await postLogs(
			keyA.raw,
			new Uint8Array([0x0a, 0xff, 0xff]),
			"application/x-protobuf",
		);
		expect(res.status).toBe(400);
	});

	test("refuses content types other than JSON or protobuf", async () => {
		// text/plain is what a web page can send without a CORS preflight.
		const res = await postLogs(keyA.raw, jsonBody(), "text/plain;charset=UTF-8");
		expect(res.status).toBe(415);
		expect(await telemetry.getTrace(traceId)).toBeNull();
	});

	test("accepts gzip-compressed bodies", async () => {
		const res = await testApp.request("/v1/logs", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${keyA.raw}`,
				"Content-Type": "application/x-protobuf",
				"Content-Encoding": "gzip",
			},
			body: Bun.gzipSync(protobufBody().slice()).slice(),
		});
		expect(res.status).toBe(200);
		expect((await telemetry.getTrace(traceId))?.total_turns).toBe(1);
	});

	test("refuses a gzip body that inflates past the cap", async () => {
		const bomb = Bun.gzipSync(new Uint8Array(64 * 1024 * 1024));
		const res = await testApp.request("/v1/logs", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${keyA.raw}`,
				"Content-Type": "application/x-protobuf",
				"Content-Encoding": "gzip",
			},
			body: bomb.slice(),
		});
		expect(res.status).toBe(413);
	});

	test("refuses protobuf with more elements than the cap", async () => {
		// Each `12 00` is an empty ScopeLogs; nest them inside one ResourceLogs.
		const inner = new Uint8Array(400_000).map((_, i) => (i % 2 === 0 ? 0x12 : 0x00));
		const header = [0x0a, ...varint(inner.length)];
		const body = new Uint8Array([...header, ...inner]);
		const res = await postLogs(keyA.raw, body, "application/x-protobuf");
		expect(res.status).toBe(400);
	});

	test("one bad record does not fail the batch", async () => {
		const bytes = ProtobufLogsSerializer.serializeRequest([
			record("claude_code.api_request", T0, {
				"session.id": SESSION,
				request_id: "req_bad",
				duration_ms: 1e20,
			}),
			...events,
		]);
		if (!bytes) throw new Error("serializer returned nothing");
		const res = await postLogs(keyA.raw, bytes, "application/x-protobuf");
		expect(res.status).toBe(200);
		expect((await telemetry.getTrace(traceId))?.total_cost_usd).toBe(0.25);
	});

	test("a rejected tool decision is an ended, failed tool call", async () => {
		const bytes = ProtobufLogsSerializer.serializeRequest([
			record("claude_code.tool_decision", T0, {
				"session.id": SESSION,
				tool_use_id: "toolu_r",
				tool_name: "Bash",
				decision: "reject",
				source: "user_reject",
			}),
		]);
		if (!bytes) throw new Error("serializer returned nothing");
		await postLogs(keyA.raw, bytes, "application/x-protobuf");
		const [span] = await telemetry.getSpansForTrace(traceId);
		expect(span?.status).toBe("error");
		expect(span?.ended_at).not.toBeNull();
	});

	test("hook execution events are not stored", async () => {
		const bytes = ProtobufLogsSerializer.serializeRequest([
			record("claude_code.hook_execution_start", T0, {
				"session.id": SESSION,
				"event.sequence": 9,
			}),
		]);
		if (!bytes) throw new Error("serializer returned nothing");
		await postLogs(keyA.raw, bytes, "application/x-protobuf");
		expect(await telemetry.getSpansForTrace(traceId)).toHaveLength(0);
	});

	test("the same event.sequence from two processes stays two spans", async () => {
		const bytes = ProtobufLogsSerializer.serializeRequest([
			record("claude_code.api_error", T0, {
				"session.id": SESSION,
				"event.sequence": 0,
				error: "overloaded",
			}),
			record("claude_code.api_error", T0 + 86_400, {
				"session.id": SESSION,
				"event.sequence": 0,
				error: "rate_limited",
			}),
		]);
		if (!bytes) throw new Error("serializer returned nothing");
		await postLogs(keyA.raw, bytes, "application/x-protobuf");
		expect(await telemetry.getSpansForTrace(traceId)).toHaveLength(2);
	});

	test("answers 200 when telemetry is disabled, like before", async () => {
		setTelemetryProvider(null);
		const res = await postLogs(keyA.raw, protobufBody(), "application/x-protobuf");
		expect(res.status).toBe(200);
	});

	test("requires a key", async () => {
		const res = await testApp.request("/v1/logs", {
			method: "POST",
			headers: { "Content-Type": "application/x-protobuf" },
			body: protobufBody().slice(),
		});
		expect(res.status).toBe(401);
	});
});

describe("POST /v1/metrics", () => {
	test("stores data points once per distinct point", async () => {
		const body = JSON.stringify({
			resourceMetrics: [
				{
					scopeMetrics: [
						{
							metrics: [
								{
									name: "claude_code.lines_of_code.count",
									unit: "count",
									sum: {
										isMonotonic: true,
										dataPoints: [
											{
												timeUnixNano: "1764583260000000000",
												asInt: "42",
												attributes: [
													{ key: "session.id", value: { stringValue: SESSION } },
													{ key: "type", value: { stringValue: "added" } },
												],
											},
										],
									},
								},
							],
						},
					],
				},
			],
		});
		for (let i = 0; i < 2; i++) {
			const res = await testApp.request("/v1/metrics", {
				method: "POST",
				headers: { Authorization: `Bearer ${keyA.raw}`, "Content-Type": "application/json" },
				body,
			});
			expect(res.status).toBe(200);
		}

		const rows = getDb()
			.query<{ name: string; value: number; session_id: string; api_key_id: string }, []>(
				"SELECT name, value, session_id, api_key_id FROM otel_metric_points",
			)
			.all();
		expect(rows).toEqual([
			{
				name: "claude_code.lines_of_code.count",
				value: 42,
				session_id: SESSION,
				api_key_id: keyA.id,
			},
		]);
	});
});
