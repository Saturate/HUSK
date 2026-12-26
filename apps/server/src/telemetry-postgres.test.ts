import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createApiKey, createUser } from "./db.js";
import { parseEvents } from "./parsers/index.js";
import { traceIdForSession } from "./span-ids.js";
import { PostgresTelemetryProvider } from "./telemetry-postgres.js";
import { createTestApp } from "./test-helpers.js";

const url = process.env.HUSK_TEST_POSTGRES_URL;

describe.if(url !== undefined)("PostgresTelemetryProvider", () => {
	const schema = `husk_test_${crypto.randomUUID().replaceAll("-", "")}`;
	const previousUrl = process.env.HUSK_TELEMETRY_URL;
	const traceId = traceIdForSession("s1");
	const at = (second: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, second)).toISOString();
	let telemetry: PostgresTelemetryProvider;
	let apiKeyId: string;

	async function connect() {
		// @ts-expect-error -- postgres is an optional peer dependency
		const { default: postgres } = await import("postgres");
		return postgres(url);
	}

	beforeAll(async () => {
		const sql = await connect();
		await sql.unsafe(`CREATE SCHEMA ${schema}`);
		await sql.end();
		const scoped = new URL(url ?? "");
		scoped.searchParams.set("search_path", schema);
		process.env.HUSK_TELEMETRY_URL = scoped.href;
		telemetry = new PostgresTelemetryProvider();
		await telemetry.init();
	});

	afterAll(async () => {
		if (previousUrl === undefined) Reflect.deleteProperty(process.env, "HUSK_TELEMETRY_URL");
		else process.env.HUSK_TELEMETRY_URL = previousUrl;
		const sql = await connect();
		await sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
		await sql.end();
	});

	beforeEach(async () => {
		if (apiKeyId) await telemetry.deleteTraces([apiKeyId]);
		createTestApp();
		apiKeyId = createApiKey({
			userId: createUser("me", "x"),
			label: "test",
			keyHash: "h",
			keyPrefix: "p",
			expiresAt: null,
		});
	});

	const send = (lines: Record<string, unknown>[]) =>
		parseEvents(
			lines.map((line, offset) => ({
				source: "claude-code",
				host: "h",
				file: "f",
				offset,
				line: JSON.stringify({ sessionId: "s1", timestamp: at(offset), ...line }),
			})),
			{ provider: telemetry, apiKeyId },
		);

	test("text with NUL characters is stored without them", async () => {
		await send([
			{ type: "user", uuid: "1", message: { content: "a\u0000b" } },
			{
				type: "assistant",
				uuid: "2",
				requestId: "r1",
				message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] },
			},
			{
				type: "user",
				uuid: "3",
				message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "bin\u0000ary" }] },
			},
			{
				type: "user",
				uuid: "4",
				isSidechain: true,
				agentId: "a",
				message: { content: "x\u0000y" },
			},
			{ type: "custom-title", customTitle: "my\u0000title" },
		]);
		const spans = await telemetry.getSpansForTrace(traceId);
		const byKind = (kind: string) => spans.find((s) => s.kind === kind);
		expect(byKind("prompt")?.input_summary).toBe("ab");
		expect(byKind("tool")?.output_summary).toBe("binary");
		expect(byKind("subagent")?.input_summary).toBe("xy");
		expect((await telemetry.getTrace(traceId))?.title).toBe("mytitle");
	});

	const turn = {
		traceId,
		kind: "turn" as const,
		name: "turn",
		startedAt: at(1),
		inputTokens: 3,
		attributes: { request_id: "r1" },
	};

	test("a request stored under two span ids counts and lists once", async () => {
		await telemetry.ensureTrace({ traceId, apiKeyId, startedAt: at(0) });
		await telemetry.createSpan({ ...turn, spanId: "legacy" });
		await telemetry.upsertSpan({ ...turn, spanId: "merged", source: "transcript" });
		await telemetry.recomputeTraceTotals(traceId);
		expect(await telemetry.getTrace(traceId)).toMatchObject({
			total_turns: 1,
			total_input_tokens: 3,
		});
		const { events } = await telemetry.sessionEvents(traceId);
		expect(events.map((e) => e.span_id)).toEqual(["merged"]);
	});

	test("attributes are stored as objects, with NUL and backslashes handled", async () => {
		await telemetry.ensureTrace({ traceId, apiKeyId, startedAt: at(0) });
		const attributes = { request_id: "r\u00001", path: "C:\\u0000dir" };
		await telemetry.createSpan({ ...turn, spanId: "a", attributes });
		await telemetry.updateSpan(traceId, "a", { attributes });
		const span = await telemetry.getSpan(traceId, "a");
		expect(JSON.parse(span?.attributes ?? "")).toEqual({ request_id: "r1", path: "C:\\u0000dir" });
	});

	test("an emoji cut in half is dropped from attributes, whole ones stay", async () => {
		await telemetry.ensureTrace({ traceId, apiKeyId, startedAt: at(0) });
		const attributes = { cut: "x😀".slice(0, 2), whole: "x😀" };
		await telemetry.createSpan({ ...turn, spanId: "emoji", attributes });
		const span = await telemetry.getSpan(traceId, "emoji");
		expect(JSON.parse(span?.attributes ?? "")).toEqual({ cut: "x", whole: "x😀" });
	});

	test("attributes stored as JSON strings are repaired on start, more than once safely", async () => {
		await telemetry.ensureTrace({ traceId, apiKeyId, startedAt: at(0) });
		await telemetry.createSpan({ ...turn, spanId: "old" });
		const sql = await connect();
		const stored = JSON.stringify({ request_id: "r\u00001", cut: "x😀".slice(0, 2) });
		await sql.unsafe(`UPDATE ${schema}.spans SET attributes = to_jsonb($1::text)`, [stored]);
		await telemetry.init();
		await telemetry.init();
		const rows = await sql.unsafe(
			`SELECT jsonb_typeof(attributes) AS type, attributes->>'request_id' AS id FROM ${schema}.spans`,
		);
		await sql.end();
		expect([...rows]).toEqual([{ type: "object", id: "r1" }]);
	});

	test("recent events, unparented spans and deletion work per trace", async () => {
		const other = traceIdForSession("s2");
		for (const id of [traceId, other]) {
			await telemetry.ensureTrace({ traceId: id, apiKeyId, startedAt: at(0) });
			for (const second of [1, 2, 3]) {
				await telemetry.createSpan({
					traceId: id,
					spanId: `tool-${second}`,
					kind: "tool",
					name: "tool/x",
					startedAt: at(second),
				});
			}
		}
		const recent = await telemetry.recentEvents([traceId, other, "none"], 2);
		expect(recent.get(traceId)?.map((e) => e.span_id)).toEqual(["tool-3", "tool-2"]);
		expect(recent.get(other)).toHaveLength(2);
		expect(recent.get("none")).toEqual([]);
		const open = await telemetry.unparentedSpans(traceId, at(2));
		expect(open.map((s) => s.span_id)).toEqual(["tool-1", "tool-2"]);

		await telemetry.deleteTraces([apiKeyId]);
		expect(await telemetry.getTrace(traceId)).toBeNull();
		expect(await telemetry.getSpansForTrace(other)).toEqual([]);
	});
});
