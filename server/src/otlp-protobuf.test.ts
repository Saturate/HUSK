import { describe, expect, test } from "bun:test";
import { ProtobufLogsSerializer, ProtobufMetricsSerializer } from "@opentelemetry/otlp-transformer";
import { decodeLogsRequest, decodeMetricsRequest, flattenAttributes } from "./otlp-protobuf.js";

// The official exporter-side serializer produces the bytes, so the decoder is
// checked against the real encoding rather than a hand-made fixture.
const resourceAttributes = { "service.name": "claude-code", "service.version": "2.5.0" };
const resource = {
	attributes: resourceAttributes,
	asyncAttributesPending: false,
	getRawAttributes: () => Object.entries(resourceAttributes),
	merge: () => resource,
};
const scope = { name: "com.anthropic.claude_code.events", version: "2.5.0" };

describe("decodeLogsRequest", () => {
	test("decodes a log record produced by the OTel serializer", () => {
		const bytes = ProtobufLogsSerializer.serializeRequest([
			{
				hrTime: [1764583200, 500000000],
				hrTimeObserved: [1764583200, 600000000],
				resource,
				instrumentationScope: scope,
				attributes: {
					"session.id": "s1",
					input_tokens: 120,
					cost_usd: 0.25,
					success: true,
					tags: ["a", "b"],
				},
				body: "claude_code.api_request",
				eventName: "claude_code.api_request",
				severityNumber: 9,
				severityText: "INFO",
				droppedAttributesCount: 0,
			},
		]);
		if (!bytes) throw new Error("serializer returned nothing");

		const req = decodeLogsRequest(bytes);
		const rl = req.resourceLogs[0];
		expect(flattenAttributes(rl?.resource?.attributes)).toEqual({
			"service.name": "claude-code",
			"service.version": "2.5.0",
		});
		const sl = rl?.scopeLogs[0];
		expect(sl?.scope?.name).toBe("com.anthropic.claude_code.events");
		const rec = sl?.logRecords[0];
		expect(rec?.timeUnixNano).toBe("1764583200500000000");
		expect(rec?.body?.stringValue).toBe("claude_code.api_request");
		expect(rec?.eventName).toBe("claude_code.api_request");
		expect(rec?.severityNumber).toBe(9);
		expect(flattenAttributes(rec?.attributes)).toEqual({
			"session.id": "s1",
			input_tokens: 120,
			cost_usd: 0.25,
			success: true,
			tags: ["a", "b"],
		});
	});

	test("rejects truncated input instead of returning partial data", () => {
		const bytes = ProtobufLogsSerializer.serializeRequest([
			{
				hrTime: [1, 0],
				hrTimeObserved: [1, 0],
				resource,
				instrumentationScope: scope,
				attributes: { "session.id": "s1" },
				body: "x",
				droppedAttributesCount: 0,
			},
		]);
		if (!bytes) throw new Error("serializer returned nothing");
		expect(() => decodeLogsRequest(bytes.subarray(0, bytes.length - 3))).toThrow();
	});
});

describe("decodeMetricsRequest", () => {
	test("decodes a sum data point produced by the OTel serializer", () => {
		const bytes = ProtobufMetricsSerializer.serializeRequest({
			resource,
			scopeMetrics: [
				{
					scope,
					metrics: [
						{
							descriptor: {
								name: "claude_code.cost.usage",
								description: "Cost",
								unit: "USD",
								valueType: 1,
							},
							aggregationTemporality: 0,
							dataPointType: 3,
							isMonotonic: true,
							dataPoints: [
								{
									startTime: [1764583200, 0],
									endTime: [1764583260, 0],
									attributes: { "session.id": "s1", model: "claude-opus-5-5" },
									value: 0.42,
								},
							],
						},
					],
				},
			],
		});
		if (!bytes) throw new Error("serializer returned nothing");

		const req = decodeMetricsRequest(bytes);
		const metric = req.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0];
		expect(metric?.name).toBe("claude_code.cost.usage");
		expect(metric?.unit).toBe("USD");
		expect(metric?.sum?.isMonotonic).toBe(true);
		const dp = metric?.sum?.dataPoints[0];
		expect(dp?.asDouble).toBe(0.42);
		expect(dp?.timeUnixNano).toBe("1764583260000000000");
		expect(flattenAttributes(dp?.attributes)).toEqual({
			"session.id": "s1",
			model: "claude-opus-5-5",
		});
	});
});
