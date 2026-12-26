import { beforeEach, describe, expect, test } from "bun:test";
import { ProtobufTraceSerializer } from "@opentelemetry/otlp-transformer";
import type { app } from "./app.js";
import { createApiKey, createUser } from "./db.js";
import { SqliteTelemetryProvider } from "./telemetry-sqlite.js";
import { setTelemetryProvider } from "./telemetry.js";
import { createTestApp } from "./test-helpers.js";

let testApp: typeof app;
let telemetry: SqliteTelemetryProvider;
let key: string;

const TRACE_ID = "0af7651916cd43dd8448eb211c80319c";

beforeEach(async () => {
	testApp = createTestApp();
	telemetry = new SqliteTelemetryProvider();
	setTelemetryProvider(telemetry);
	key = `husk_${crypto.randomUUID().replaceAll("-", "")}`;
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
	createApiKey({
		userId: createUser("u", "x"),
		label: "k",
		keyHash: Buffer.from(digest).toString("hex"),
		keyPrefix: key.slice(0, 12),
		expiresAt: null,
	});
});

const jsonBody = JSON.stringify({
	resourceSpans: [
		{
			scopeSpans: [
				{
					spans: [
						{
							traceId: TRACE_ID,
							spanId: "b7ad6b7169203331",
							name: "tool/Bash",
							kind: 1,
							startTimeUnixNano: "1796212800000000000",
							endTimeUnixNano: "1796212801000000000",
							attributes: [{ key: "tool.name", value: { stringValue: "Bash" } }],
						},
					],
				},
			],
		},
	],
});

function protobufBody(): Uint8Array {
	const resourceAttributes = { "service.name": "claude-code" };
	const resource = {
		attributes: resourceAttributes,
		asyncAttributesPending: false,
		getRawAttributes: () => Object.entries(resourceAttributes),
		merge: () => resource,
	};
	const bytes = ProtobufTraceSerializer.serializeRequest([
		{
			name: "tool/Bash",
			kind: 0,
			spanContext: () => ({ traceId: TRACE_ID, spanId: "b7ad6b7169203331", traceFlags: 1 }),
			startTime: [1796212800, 0],
			endTime: [1796212801, 0],
			duration: [1, 0],
			ended: true,
			status: { code: 2, message: "boom" },
			attributes: { "tool.name": "Bash" },
			links: [],
			events: [],
			resource,
			instrumentationScope: { name: "test" },
			droppedAttributesCount: 0,
			droppedEventsCount: 0,
			droppedLinksCount: 0,
		},
	]);
	if (!bytes) throw new Error("serializer returned nothing");
	return bytes.slice();
}

function post(body: Uint8Array | string, headers: Record<string, string>) {
	return testApp.request("/v1/traces", {
		method: "POST",
		headers: { Authorization: `Bearer ${key}`, ...headers },
		body: typeof body === "string" ? body : body.slice(),
	});
}

describe("POST /v1/traces", () => {
	test("refuses text/plain, which a web page can send without a preflight", async () => {
		const res = await post(jsonBody, { "Content-Type": "text/plain" });
		expect(res.status).toBe(415);
		expect(await telemetry.getTrace(TRACE_ID)).toBeNull();
	});

	test("accepts gzip JSON", async () => {
		const res = await post(Bun.gzipSync(new TextEncoder().encode(jsonBody)), {
			"Content-Type": "application/json",
			"Content-Encoding": "gzip",
		});
		expect(res.status).toBe(200);
		expect(await telemetry.getSpansForTrace(TRACE_ID)).toHaveLength(1);
	});

	test("accepts protobuf from the OTel serializer", async () => {
		const res = await post(protobufBody(), { "Content-Type": "application/x-protobuf" });
		expect(res.status).toBe(200);
		const [span] = await telemetry.getSpansForTrace(TRACE_ID);
		expect(span?.span_id).toBe("b7ad6b7169203331");
		expect(span?.tool_name).toBe("Bash");
		expect(span?.status).toBe("error");
		expect(span?.duration_ms).toBe(1000);
	});

	test("skips spans with empty or malformed ids", async () => {
		const body = JSON.stringify({
			resourceSpans: [
				{
					scopeSpans: [
						{
							spans: [
								{
									traceId: "",
									spanId: "",
									name: "x",
									kind: 1,
									startTimeUnixNano: "1",
									attributes: [],
								},
								{
									traceId: "zz",
									spanId: "b7ad6b7169203331",
									name: "x",
									kind: 1,
									startTimeUnixNano: "1",
									attributes: [],
								},
							],
						},
					],
				},
			],
		});
		const res = await post(body, { "Content-Type": "application/json" });
		expect(res.status).toBe(200);
		expect(await telemetry.getTrace("")).toBeNull();
		expect(await telemetry.getTrace("zz")).toBeNull();
	});

	test("a transient storage error answers 503 so the sender retries", async () => {
		const real = telemetry;
		const locked = Object.assign(Object.create(real), {
			startTrace: async () => {
				throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
			},
		});
		setTelemetryProvider(locked);
		const res = await post(jsonBody, { "Content-Type": "application/json" });
		expect(res.status).toBe(503);
		expect(res.headers.get("Retry-After")).toBe("5");
	});

	test("answers 200 and drops data when telemetry is disabled", async () => {
		setTelemetryProvider(null);
		const res = await post(jsonBody, { "Content-Type": "application/json" });
		expect(res.status).toBe(200);
	});
});
