import { beforeEach, describe, expect, test } from "bun:test";
import type { app } from "./app.js";
import { createApiKey, createUser, getDb } from "./db.js";
import { traceIdForSession } from "./span-ids.js";
import { SqliteTelemetryProvider } from "./telemetry-sqlite.js";
import { setTelemetryProvider } from "./telemetry.js";
import { createTestApp } from "./test-helpers.js";

// Trace IDs derive from session IDs, which travel in plain text. Every write
// path must refuse a key of another user, not just the newer ingest routes.

let testApp: typeof app;
let telemetry: SqliteTelemetryProvider;

async function makeKey(userId: string): Promise<{ id: string; raw: string }> {
	const raw = `husk_${crypto.randomUUID().replaceAll("-", "")}`;
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
	const id = createApiKey({
		userId,
		label: "k",
		keyHash: Buffer.from(digest).toString("hex"),
		keyPrefix: raw.slice(0, 12),
		expiresAt: null,
	});
	return { id, raw };
}

function post(key: string, path: string, body: unknown) {
	return testApp.request(path, {
		method: "POST",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

const SESSION = "victim-session";
const traceId = traceIdForSession(SESSION);
let victimUser: string;
let victim: { id: string; raw: string };
let attacker: { id: string; raw: string };

beforeEach(async () => {
	testApp = createTestApp();
	telemetry = new SqliteTelemetryProvider();
	setTelemetryProvider(telemetry);
	victimUser = createUser("victim", "x");
	victim = await makeKey(victimUser);
	attacker = await makeKey(createUser("attacker", "x"));
	await post(victim.raw, "/telemetry/ingest/traces", { trace_id: traceId });
	await post(victim.raw, "/telemetry/ingest/spans", {
		spans: [
			{
				trace_id: traceId,
				span_id: "aaaa000000000001",
				name: "turn",
				kind: "turn",
				started_at: "2026-12-01T10:00:00Z",
				cost_usd: 0.5,
			},
		],
	});
});

function spanCount(): number {
	return (
		getDb()
			.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM spans WHERE trace_id = ?")
			.get(traceId)?.n ?? -1
	);
}

describe("legacy ingest routes enforce trace ownership", () => {
	test("/telemetry/ingest/spans refuses another user's trace", async () => {
		const res = await post(attacker.raw, "/telemetry/ingest/spans", {
			spans: [
				{
					trace_id: traceId,
					span_id: "evil000000000001",
					name: "turn",
					kind: "turn",
					started_at: "2026-12-01T10:00:01Z",
					cost_usd: 12345,
				},
			],
		});
		expect(res.status).toBe(201);
		expect(await res.json()).toEqual({ created: 0, rejected: 1 });
		expect(spanCount()).toBe(1);
	});

	test("/telemetry/ingest/traces cannot end another user's trace", async () => {
		const res = await post(attacker.raw, "/telemetry/ingest/traces", {
			trace_id: traceId,
			action: "end",
			totals: { total_cost_usd: 99999 },
		});
		expect(res.status).toBe(403);
		expect((await telemetry.getTrace(traceId))?.total_cost_usd).not.toBe(99999);
	});

	test("/telemetry/ingest/traces start is idempotent for the owner and refused for others", async () => {
		const again = await post(victim.raw, "/telemetry/ingest/traces", { trace_id: traceId });
		expect(again.status).toBe(200);
		const hostile = await post(attacker.raw, "/telemetry/ingest/traces", { trace_id: traceId });
		expect(hostile.status).toBe(403);
	});

	test("/telemetry/ingest/spans/:id/end cannot touch another user's span", async () => {
		const res = await post(attacker.raw, "/telemetry/ingest/spans/aaaa000000000001/end", {
			cost_usd: 777,
			status: "error",
		});
		expect(res.status).toBe(403);
		const [span] = await telemetry.getSpansForTrace(traceId);
		expect(span?.cost_usd).toBe(0.5);
		expect(span?.status).toBe("ok");
	});

	test("a second key of the same user can still write", async () => {
		const second = await makeKey(victimUser);
		const res = await post(second.raw, "/telemetry/ingest/traces", {
			trace_id: traceId,
			action: "end",
			totals: { total_cost_usd: 1 },
		});
		expect(res.status).toBe(200);
	});

	test("/v1/traces skips spans for another user's trace", async () => {
		const res = await post(attacker.raw, "/v1/traces", {
			resourceSpans: [
				{
					scopeSpans: [
						{
							spans: [
								{
									traceId,
									spanId: "evil000000000002",
									name: "turn/1",
									kind: 1,
									startTimeUnixNano: "1796212800000000000",
									attributes: [{ key: "gen_ai.request.model", value: { stringValue: "x" } }],
								},
							],
						},
					],
				},
			],
		});
		expect(res.status).toBe(200);
		expect(spanCount()).toBe(1);
	});
});
