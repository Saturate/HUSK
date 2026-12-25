import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { getLogger } from "@logtape/logtape";
import { type Context, Hono } from "hono";
import { keyWithScope } from "./auth.js";
import { calculateCost } from "./cost.js";
import { isTransientDbError, isUniqueViolation } from "./db-errors.js";
import { getDb } from "./db.js";
import type { AppEnv } from "./env.js";
import { storeMetricsRequest } from "./otel-metrics.js";
import {
	parseJsonLogsRequest,
	parseJsonMetricsRequest,
	parseJsonTracesRequest,
} from "./otlp-json.js";
import { processLogsRequest } from "./otlp-log-converter.js";
import {
	type OtlpLogsRequest,
	type OtlpMetricsRequest,
	type OtlpTracesRequest,
	decodeLogsRequest,
	decodeMetricsRequest,
	decodeTracesRequest,
} from "./otlp-protobuf.js";
import type { SpanKind } from "./telemetry.js";
import { getTelemetryProviderOrNull } from "./telemetry.js";
import { canWriteTrace } from "./trace-ownership.js";
import { ingestWhileUserExists } from "./user-ingests.js";

const log = getLogger(["husk", "otlp"]);

// --- OTLP JSON types (simplified) ---

interface OtlpAttribute {
	key: string;
	value: {
		stringValue?: string;
		intValue?: string | number;
		doubleValue?: number;
		boolValue?: boolean;
		arrayValue?: { values: Array<{ stringValue?: string }> };
	};
}

// --- Helpers ---

function parseOtlpAttributes(attrs?: OtlpAttribute[]): Record<string, unknown> {
	if (!attrs) return {};
	const result: Record<string, unknown> = {};
	for (const attr of attrs) {
		const v = attr.value;
		if (v.stringValue !== undefined) result[attr.key] = v.stringValue;
		else if (v.intValue !== undefined) result[attr.key] = Number(v.intValue);
		else if (v.doubleValue !== undefined) result[attr.key] = v.doubleValue;
		else if (v.boolValue !== undefined) result[attr.key] = v.boolValue;
		else if (v.arrayValue) {
			result[attr.key] = v.arrayValue.values.map((v) => v.stringValue ?? "");
		}
	}
	return result;
}

function nanoToIso(nano: string | undefined): string | null {
	if (!nano || nano === "0") return null;
	try {
		return new Date(Number(BigInt(nano) / 1_000_000n)).toISOString();
	} catch {
		return null;
	}
}

function nanoDiffMs(startNano: string, endNano: string | undefined): number | null {
	if (!endNano || endNano === "0") return null;
	try {
		return Number((BigInt(endNano) - BigInt(startNano)) / 1_000_000n);
	} catch {
		return null;
	}
}

function deriveSpanKind(name: string, attrs: Record<string, unknown>): SpanKind {
	const explicit = attrs["husk.span.kind"] as string | undefined;
	if (explicit) return explicit as SpanKind;

	if (name.startsWith("turn/") || name === "turn") return "turn";
	if (name.startsWith("tool/")) return "tool";
	if (name.startsWith("subagent/")) return "subagent";
	if (name.startsWith("skill/")) return "skill";
	if (name === "prompt" || name.startsWith("prompt")) return "prompt";
	if (name.includes("compact")) return "compaction";
	if (name.includes("permission")) return "permission";
	if (name.includes("notification")) return "notification";

	// GenAI convention: chat spans are turns
	if (attrs["gen_ai.operation.name"] === "chat") return "turn";
	// Tool execution spans
	if (attrs["tool.name"]) return "tool";

	return "tool";
}

function extractDomainFields(attrs: Record<string, unknown>) {
	return {
		model:
			(attrs["gen_ai.request.model"] as string) ??
			(attrs["llm.model"] as string) ??
			(attrs.model as string) ??
			null,
		toolName: (attrs["tool.name"] as string) ?? (attrs["husk.tool_name"] as string) ?? null,
		inputSummary:
			(attrs["husk.input_summary"] as string) ??
			(attrs["gen_ai.prompt"] as string)?.slice(0, 2000) ??
			null,
		inputTokens:
			(attrs["gen_ai.usage.input_tokens"] as number) ??
			(attrs["llm.usage.prompt_tokens"] as number) ??
			null,
		outputTokens:
			(attrs["gen_ai.usage.output_tokens"] as number) ??
			(attrs["llm.usage.completion_tokens"] as number) ??
			null,
		cacheReadTokens: (attrs["gen_ai.usage.cache_read_tokens"] as number) ?? null,
		cacheCreateTokens: (attrs["gen_ai.usage.cache_create_tokens"] as number) ?? null,
		exitCode: (attrs["process.exit_code"] as number) ?? null,
		outputSize: (attrs["husk.output_size"] as number) ?? null,
		linkedTraceId: (attrs["husk.linked_trace_id"] as string) ?? null,
		project: (attrs["husk.project"] as string) ?? (attrs["project.name"] as string) ?? null,
		gitBranch: (attrs["husk.git_branch"] as string) ?? (attrs["vcs.branch"] as string) ?? null,
		agentType: (attrs["husk.agent_type"] as string) ?? (attrs["agent.type"] as string) ?? null,
	};
}

// --- Router ---

export const otlpReceiver = new Hono<AppEnv>();
const ingestKey = keyWithScope("ingest");

// Conditional auth: skip bearer check when HUSK_OTLP_AUTH=false
otlpReceiver.use("/v1/*", async (c, next) => {
	const authRequired = process.env.HUSK_OTLP_AUTH !== "false";
	if (!authRequired) return next();
	return ingestKey(c, next);
});

otlpReceiver.use("/v1/*", ingestWhileUserExists);

otlpReceiver.post("/v1/traces", async (c) => {
	const raw = await readOtlpBody(c);
	if (!raw.ok) return raw.res;

	let body: OtlpTracesRequest | null;
	try {
		body = raw.protobuf
			? decodeTracesRequest(raw.bytes)
			: parseJsonTracesRequest(JSON.parse(new TextDecoder().decode(raw.bytes)));
	} catch {
		body = null;
	}
	if (!body) return c.json({ error: "Invalid OTLP traces payload" }, 400);

	// Telemetry disabled: accept and drop, so exporters and the relay don't retry forever.
	const provider = getTelemetryProviderOrNull();
	if (!provider) return c.json({});

	if (!body.resourceSpans?.length) {
		log.warn("No resourceSpans in OTLP body");
		return c.json({});
	}

	let apiKeyId = c.get("apiKey")?.id;
	if (!apiKeyId) {
		const row = getDb()
			.query<{ id: string }, []>("SELECT id FROM api_keys WHERE is_active = 1 LIMIT 1")
			.get();
		apiKeyId = row?.id ?? "otlp-anonymous";
	}
	log.info("OTLP: {count} resourceSpans, apiKeyId={key}", {
		count: body.resourceSpans.length,
		key: apiKeyId,
	});
	const seenTraces = new Set<string>();
	const forbiddenTraces = new Set<string>();
	let spanCount = 0;

	for (const rs of body.resourceSpans) {
		const resourceAttrs = parseOtlpAttributes(rs.resource?.attributes);
		const serviceName = (resourceAttrs["service.name"] as string) ?? null;

		for (const ss of rs.scopeSpans) {
			for (const span of ss.spans) {
				const traceId = span.traceId.toLowerCase();
				const spanId = span.spanId.toLowerCase();
				const parentSpanId = span.parentSpanId ? span.parentSpanId.toLowerCase() : null;
				// An empty or malformed trace id would become one shared trace that
				// every later ID-less span gets refused from.
				if (!/^[0-9a-f]{32}$/.test(traceId) || !/^[0-9a-f]{16}$/.test(spanId)) {
					continue;
				}
				const attrs = parseOtlpAttributes(span.attributes);
				const domain = extractDomainFields(attrs);

				// Auto-create trace on first span
				if (!seenTraces.has(traceId)) {
					seenTraces.add(traceId);
					const existing = await provider.getTrace(traceId);
					if (existing && !canWriteTrace(existing, apiKeyId)) {
						forbiddenTraces.add(traceId);
					} else if (!existing) {
						try {
							await provider.startTrace({
								traceId,
								apiKeyId,
								project: domain.project ?? serviceName,
								gitBranch: domain.gitBranch,
								model: domain.model,
								agentType: domain.agentType,
								startedAt: nanoToIso(span.startTimeUnixNano) ?? new Date().toISOString(),
							});
						} catch (err) {
							if (isTransientDbError(err)) throw err;
							log.error("Trace creation failed for {id}: {error}", {
								id: traceId,
								error: err instanceof Error ? err.message : String(err),
							});
						}
						// Another key may have created it between the read and the insert.
						const created = await provider.getTrace(traceId);
						if (!created || !canWriteTrace(created, apiKeyId)) forbiddenTraces.add(traceId);
					}
				}

				if (forbiddenTraces.has(traceId)) continue;

				const kind = deriveSpanKind(span.name, attrs);
				const startedAt = nanoToIso(span.startTimeUnixNano) ?? new Date().toISOString();
				const endedAt = nanoToIso(span.endTimeUnixNano);
				const durationMs = nanoDiffMs(span.startTimeUnixNano, span.endTimeUnixNano);
				const statusCode = span.status?.code ?? 0;
				const status = statusCode === 2 ? "error" : "ok";

				let costUsd: number | null = null;
				if (domain.model && domain.inputTokens && domain.outputTokens) {
					costUsd = calculateCost({
						model: domain.model,
						inputTokens: domain.inputTokens,
						outputTokens: domain.outputTokens,
						cacheReadTokens: domain.cacheReadTokens ?? 0,
						cacheCreateTokens: domain.cacheCreateTokens ?? 0,
					});
				}

				// Strip domain fields from attributes to avoid duplication
				const remainingAttrs = { ...attrs };
				for (const key of [
					"gen_ai.request.model",
					"llm.model",
					"model",
					"tool.name",
					"husk.tool_name",
					"husk.input_summary",
					"gen_ai.prompt",
					"gen_ai.usage.input_tokens",
					"llm.usage.prompt_tokens",
					"gen_ai.usage.output_tokens",
					"llm.usage.completion_tokens",
					"gen_ai.usage.cache_read_tokens",
					"gen_ai.usage.cache_create_tokens",
					"process.exit_code",
					"husk.output_size",
					"husk.linked_trace_id",
					"husk.span.kind",
					"husk.project",
					"project.name",
					"husk.git_branch",
					"vcs.branch",
					"husk.agent_type",
					"agent.type",
				]) {
					delete remainingAttrs[key];
				}

				try {
					await provider.createSpan({
						traceId,
						spanId,
						parentSpanId,
						status,
						name: span.name,
						kind,
						startedAt,
						endedAt,
						durationMs,
						toolName: domain.toolName,
						inputSummary: domain.inputSummary,
						exitCode: domain.exitCode,
						outputSize: domain.outputSize,
						model: domain.model,
						inputTokens: domain.inputTokens,
						outputTokens: domain.outputTokens,
						cacheReadTokens: domain.cacheReadTokens,
						cacheCreateTokens: domain.cacheCreateTokens,
						costUsd,
						attributes: Object.keys(remainingAttrs).length > 0 ? remainingAttrs : null,
						linkedTraceId: domain.linkedTraceId,
					});
					spanCount++;
				} catch (err) {
					if (isTransientDbError(err)) throw err;
					if (isUniqueViolation(err)) continue;
					log.warn("Failed to create span {id}: {error}", {
						id: spanId,
						error: err instanceof Error ? err.message : String(err),
					});
				}
			}
		}
	}

	log.info("OTLP ingested {spans} spans across {traces} traces", {
		spans: spanCount,
		traces: seenTraces.size,
	});

	return c.json({});
});

// Exporters retry whole batches, so oversized bodies are refused up front
// rather than half-processed.
/**
 * OTel exporters send batches of a few hundred records; 4 MB leaves room
 * and bounds what a JSON body of tiny objects can cost to parse. Applies to
 * the inflated size of gzip bodies too.
 */
export const MAX_OTLP_BODY_BYTES = 4 * 1024 * 1024;

type OtlpBody = { ok: true; protobuf: boolean; bytes: Uint8Array } | { ok: false; res: Response };

/**
 * Read an OTLP/HTTP body: only the two OTLP content types (anything else,
 * e.g. text/plain from a web page's simple request, is refused), and gzip or
 * no encoding as the OTLP spec requires servers to support.
 */
async function readOtlpBody(c: Context<AppEnv>): Promise<OtlpBody> {
	const contentType = (c.req.header("Content-Type") ?? "").toLowerCase();
	const protobuf = contentType.startsWith("application/x-protobuf");
	if (!protobuf && !contentType.startsWith("application/json")) {
		return { ok: false, res: c.json({ error: "Unsupported Content-Type" }, 415) };
	}

	const raw = new Uint8Array(await c.req.arrayBuffer());
	const encoding = (c.req.header("Content-Encoding") ?? "identity").toLowerCase();
	let bytes = raw;
	if (encoding === "gzip") {
		try {
			bytes = new Uint8Array(gunzipSync(raw, { maxOutputLength: MAX_OTLP_BODY_BYTES }));
		} catch (err) {
			const tooLarge = err instanceof RangeError || String(err).includes("maxOutputLength");
			return tooLarge
				? { ok: false, res: c.json({ error: "Payload too large" }, 413) }
				: { ok: false, res: c.json({ error: "Invalid gzip body" }, 400) };
		}
	} else if (encoding !== "identity") {
		return { ok: false, res: c.json({ error: "Unsupported Content-Encoding" }, 415) };
	}
	if (bytes.byteLength > MAX_OTLP_BODY_BYTES) {
		return { ok: false, res: c.json({ error: "Payload too large" }, 413) };
	}
	return { ok: true, protobuf, bytes };
}

/** Caller's key; with HUSK_OTLP_AUTH=false fall back to the first active key. */
function resolveApiKeyId(keyId: string | undefined): string {
	if (keyId) return keyId;
	const row = getDb()
		.query<{ id: string }, []>("SELECT id FROM api_keys WHERE is_active = 1 LIMIT 1")
		.get();
	return row?.id ?? "otlp-anonymous";
}

// Claude Code (and Codex) send their events as OTLP logs.
otlpReceiver.post("/v1/logs", async (c) => {
	const body = await readOtlpBody(c);
	if (!body.ok) return body.res;

	let request: OtlpLogsRequest | null;
	try {
		request = body.protobuf
			? decodeLogsRequest(body.bytes)
			: parseJsonLogsRequest(JSON.parse(new TextDecoder().decode(body.bytes)));
	} catch {
		request = null;
	}
	if (!request) return c.json({ error: "Invalid OTLP logs payload" }, 400);

	// Telemetry disabled: accept and drop, so exporters and the relay don't retry forever.
	const provider = getTelemetryProviderOrNull();
	if (!provider) return c.json({});

	const result = await processLogsRequest(request, provider, resolveApiKeyId(c.get("apiKey")?.id));
	if (result.spans > 0 || result.failed > 0) {
		log.info("OTLP logs: {spans} spans across {traces} traces, {failed} records skipped", {
			spans: result.spans,
			traces: result.traces,
			failed: result.failed,
		});
	}
	return c.json({});
});

otlpReceiver.post("/v1/metrics", async (c) => {
	const body = await readOtlpBody(c);
	if (!body.ok) return body.res;

	let request: OtlpMetricsRequest | null;
	try {
		request = body.protobuf
			? decodeMetricsRequest(body.bytes)
			: parseJsonMetricsRequest(JSON.parse(new TextDecoder().decode(body.bytes)));
	} catch {
		request = null;
	}
	if (!request) return c.json({ error: "Invalid OTLP metrics payload" }, 400);

	const stored = storeMetricsRequest(request, resolveApiKeyId(c.get("apiKey")?.id));
	log.debug("OTLP metrics: stored {stored} data points", { stored });
	return c.json({});
});
