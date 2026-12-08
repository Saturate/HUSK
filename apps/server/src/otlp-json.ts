import { z } from "zod";
import type {
	OtlpAnyValue,
	OtlpKeyValue,
	OtlpLogsRequest,
	OtlpMetricsRequest,
	OtlpTracesRequest,
} from "./otlp-protobuf.js";

// OTLP/JSON allows int64 as number or string; normalize to the protobuf
// decoder's string form so both encodings feed the same converter.
const int64 = z.union([z.string(), z.number()]).transform((v) => String(v));

const anyValue: z.ZodType<OtlpAnyValue> = z.lazy(() =>
	z.object({
		stringValue: z.string().optional(),
		boolValue: z.boolean().optional(),
		intValue: int64.optional(),
		doubleValue: z.number().optional(),
		bytesValue: z.string().optional(),
		arrayValue: z.object({ values: z.array(anyValue).default([]) }).optional(),
		kvlistValue: z.object({ values: z.array(keyValue).default([]) }).optional(),
	}),
);

const keyValue: z.ZodType<OtlpKeyValue> = z.lazy(() =>
	z.object({ key: z.string(), value: anyValue.default({}) }),
);

const attributes = z.array(keyValue).default([]);
const resource = z.object({ attributes }).optional();
const scope = z.object({ name: z.string().optional(), version: z.string().optional() }).optional();

const logRecord = z.object({
	timeUnixNano: int64.optional(),
	observedTimeUnixNano: int64.optional(),
	severityNumber: z.number().optional(),
	severityText: z.string().optional(),
	body: anyValue.optional(),
	attributes,
	traceId: z.string().optional(),
	spanId: z.string().optional(),
	eventName: z.string().optional(),
});

const logsRequest = z.object({
	resourceLogs: z
		.array(
			z.object({
				resource,
				scopeLogs: z
					.array(z.object({ scope, logRecords: z.array(logRecord).default([]) }))
					.default([]),
			}),
		)
		.default([]),
});

const numberPoint = z.object({
	attributes,
	startTimeUnixNano: int64.optional(),
	timeUnixNano: int64.optional(),
	asDouble: z.number().optional(),
	asInt: int64.optional(),
});

const histogramPoint = z.object({
	attributes,
	startTimeUnixNano: int64.optional(),
	timeUnixNano: int64.optional(),
	count: int64.optional(),
	sum: z.number().optional(),
});

const metric = z.object({
	name: z.string(),
	description: z.string().optional(),
	unit: z.string().optional(),
	gauge: z.object({ dataPoints: z.array(numberPoint).default([]) }).optional(),
	sum: z
		.object({
			dataPoints: z.array(numberPoint).default([]),
			aggregationTemporality: z.number().optional(),
			isMonotonic: z.boolean().optional(),
		})
		.optional(),
	histogram: z
		.object({
			dataPoints: z.array(histogramPoint).default([]),
			aggregationTemporality: z.number().optional(),
		})
		.optional(),
});

const metricsRequest = z.object({
	resourceMetrics: z
		.array(
			z.object({
				resource,
				scopeMetrics: z
					.array(z.object({ scope, metrics: z.array(metric).default([]) }))
					.default([]),
			}),
		)
		.default([]),
});

const span = z.object({
	traceId: z.string(),
	spanId: z.string(),
	parentSpanId: z.string().optional(),
	name: z.string(),
	kind: z.number().default(0),
	startTimeUnixNano: int64,
	endTimeUnixNano: int64.optional(),
	status: z.object({ code: z.number().optional(), message: z.string().optional() }).optional(),
	attributes,
});

const tracesRequest = z.object({
	resourceSpans: z
		.array(
			z.object({
				resource,
				scopeSpans: z.array(z.object({ scope, spans: z.array(span).default([]) })).default([]),
			}),
		)
		.default([]),
});

export function parseJsonTracesRequest(body: unknown): OtlpTracesRequest | null {
	const parsed = tracesRequest.safeParse(body);
	return parsed.success ? parsed.data : null;
}

export function parseJsonLogsRequest(body: unknown): OtlpLogsRequest | null {
	const parsed = logsRequest.safeParse(body);
	return parsed.success ? parsed.data : null;
}

export function parseJsonMetricsRequest(body: unknown): OtlpMetricsRequest | null {
	const parsed = metricsRequest.safeParse(body);
	return parsed.success ? parsed.data : null;
}
