import { getLogger } from "@logtape/logtape";
import { isTransientDbError } from "./db-errors.js";
import type { OtlpLogsRequest } from "./otlp-protobuf.js";
import { anyValueToJs, flattenAttributes } from "./otlp-protobuf.js";
import { deterministicSpanId, traceIdForSession } from "./span-ids.js";
import type { UpsertSpanParams } from "./span-merge.js";
import type { SpanKind, TelemetryProvider } from "./telemetry.js";
import { canWriteTrace } from "./trace-ownership.js";

const log = getLogger(["husk", "otlp-logs"]);

// --- Helpers ---

function nanoToIso(nano: string | undefined): string | null {
	if (!nano || nano === "0") return null;
	try {
		return new Date(Number(BigInt(nano) / 1_000_000n)).toISOString();
	} catch {
		return null;
	}
}

/** Shift an ISO time; returns the input unchanged when the result is not a valid date. */
function shiftIso(iso: string, deltaMs: number): string {
	const shifted = new Date(Date.parse(iso) + deltaMs);
	return Number.isNaN(shifted.getTime()) ? iso : shifted.toISOString();
}

function validIso(value: string | null): string | null {
	if (!value) return null;
	const ms = Date.parse(value);
	return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function str(v: unknown): string | null {
	return typeof v === "string" && v.length > 0 ? v : null;
}

function num(v: unknown): number | null {
	if (typeof v === "number" && Number.isFinite(v)) return v;
	if (typeof v === "string" && v.trim() !== "") {
		const n = Number(v);
		return Number.isFinite(n) ? n : null;
	}
	return null;
}

function extractToolInput(params: unknown): string | null {
	if (params === null || params === undefined) return null;
	let parsed: unknown = params;
	if (typeof params === "string") {
		try {
			parsed = JSON.parse(params);
		} catch {
			return params.slice(0, 2000);
		}
	}
	if (typeof parsed === "object" && parsed !== null) {
		const obj: Record<string, unknown> = { ...parsed };
		return str(obj.full_command) ?? str(obj.description) ?? JSON.stringify(parsed).slice(0, 2000);
	}
	return null;
}

/**
 * Key for events that carry no shared ID with the session log. Hashing the
 * record itself keeps replays of the same batch idempotent. `event.sequence`
 * restarts with every Claude Code process while `session.id` survives
 * --resume, so the sequence alone would merge different events.
 */
function recordKey(eventType: string, timestamp: string, attrs: Record<string, unknown>): string {
	const seq = attrs["event.sequence"];
	if (typeof seq === "number" || typeof seq === "string") return `${eventType}:${seq}:${timestamp}`;
	return new Bun.CryptoHasher("sha256")
		.update(`${eventType}|${timestamp}|${JSON.stringify(attrs)}`)
		.digest("hex")
		.slice(0, 24);
}

// --- Event → span mapping ---

interface Mapped {
	kind: SpanKind;
	key: string;
	span: Omit<UpsertSpanParams, "traceId" | "spanId" | "kind" | "source">;
}

function mapEvent(
	eventType: string,
	timestamp: string,
	attrs: Record<string, unknown>,
): Mapped | null {
	const name = eventType.replace(/^claude_code\./, "");

	switch (eventType) {
		case "claude_code.api_request": {
			const durationMs = num(attrs.duration_ms);
			const requestId = str(attrs.request_id);
			return {
				kind: "turn",
				key: requestId ?? recordKey(eventType, timestamp, attrs),
				span: {
					name: "turn",
					// The event is emitted when the response completes.
					startedAt: durationMs !== null ? shiftIso(timestamp, -durationMs) : timestamp,
					endedAt: timestamp,
					durationMs,
					model: str(attrs.model),
					inputTokens: num(attrs.input_tokens),
					outputTokens: num(attrs.output_tokens),
					cacheReadTokens: num(attrs.cache_read_tokens),
					cacheCreateTokens: num(attrs.cache_creation_tokens),
					costUsd: num(attrs.cost_usd),
					attributes: {
						request_id: requestId,
						effort: attrs.effort,
						speed: attrs.speed,
						query_source: attrs.query_source,
						prompt_id: attrs["prompt.id"],
					},
				},
			};
		}

		case "claude_code.tool_decision": {
			const toolUseId = str(attrs.tool_use_id);
			if (!toolUseId) break;
			const toolName = str(attrs.tool_name) ?? "unknown";
			const rejected = attrs.decision === "reject";
			return {
				kind: "tool",
				key: toolUseId,
				span: {
					name: `tool/${toolName}`,
					startedAt: timestamp,
					// A rejected call never runs; it ends at the decision and counts as failed.
					endedAt: rejected ? timestamp : null,
					toolName,
					inputSummary: extractToolInput(attrs.tool_parameters),
					status: rejected ? "error" : "ok",
					attributes: {
						tool_use_id: toolUseId,
						decision: attrs.decision,
						decision_source: attrs.source,
					},
				},
			};
		}

		case "claude_code.tool_result": {
			const toolUseId = str(attrs.tool_use_id);
			const toolName = str(attrs.tool_name) ?? "unknown";
			const durationMs = num(attrs.duration_ms);
			const failed = attrs.success === false || attrs.success === "false";
			return {
				kind: "tool",
				key: toolUseId ?? recordKey(eventType, timestamp, attrs),
				span: {
					name: `tool/${toolName}`,
					startedAt: durationMs !== null ? shiftIso(timestamp, -durationMs) : timestamp,
					endedAt: timestamp,
					durationMs,
					toolName,
					inputSummary: extractToolInput(attrs.tool_parameters),
					outputSize: num(attrs.tool_result_size_bytes),
					status: failed ? "error" : "ok",
					attributes: {
						tool_use_id: toolUseId,
						decision: attrs.decision_type,
						decision_source: attrs.decision_source,
						error: attrs.error,
						error_type: attrs.error_type,
					},
				},
			};
		}

		case "claude_code.user_prompt": {
			const promptId = str(attrs["prompt.id"]);
			return {
				kind: "prompt",
				key: promptId ?? recordKey(eventType, timestamp, attrs),
				span: {
					name: "prompt",
					startedAt: timestamp,
					endedAt: timestamp,
					// Present only with OTEL_LOG_USER_PROMPTS=1; otherwise just the length.
					inputSummary: attrs.prompt === "<REDACTED>" ? null : str(attrs.prompt),
					attributes: { prompt_id: promptId, prompt_length: attrs.prompt_length },
				},
			};
		}

		// Internal plumbing, several per tool call; kept out of traces as before.
		case "claude_code.hook_execution_start":
		case "claude_code.hook_execution_complete":
			return null;

		default:
			break;
	}

	if (!eventType.startsWith("claude_code.")) return null;
	return {
		kind: "notification",
		key: recordKey(eventType, timestamp, attrs),
		span: {
			name,
			startedAt: timestamp,
			endedAt: timestamp,
			status: eventType === "claude_code.api_error" ? "error" : "ok",
			attributes: attrs,
		},
	};
}

// --- Main converter ---

export interface LogIngestResult {
	spans: number;
	traces: number;
	rejected: number;
	failed: number;
}

/**
 * Convert Claude Code OTel log events into spans. Every write is an upsert
 * keyed by IDs the session log shares, and totals are recomputed afterwards,
 * so replays, restarts and the second source never double-count.
 */
export async function processLogsRequest(
	req: OtlpLogsRequest,
	provider: TelemetryProvider,
	apiKeyId: string,
): Promise<LogIngestResult> {
	const touched = new Set<string>();
	const rejectedTraces = new Set<string>();
	let spanCount = 0;
	let rejected = 0;
	let failed = 0;

	for (const rl of req.resourceLogs) {
		const resourceAttrs = flattenAttributes(rl.resource?.attributes);

		for (const sl of rl.scopeLogs) {
			for (const record of sl.logRecords) {
				try {
					const attrs = flattenAttributes(record.attributes);
					const eventType =
						str(anyValueToJs(record.body)) ?? str(record.eventName) ?? str(attrs["event.name"]);
					const sessionId = str(attrs["session.id"]);
					if (!eventType || !sessionId) continue;

					const timestamp =
						nanoToIso(record.timeUnixNano) ??
						validIso(str(attrs["event.timestamp"])) ??
						nanoToIso(record.observedTimeUnixNano) ??
						new Date().toISOString();

					const mapped = mapEvent(eventType, timestamp, attrs);
					if (!mapped) continue;

					const traceId = traceIdForSession(sessionId);
					if (rejectedTraces.has(traceId)) {
						rejected++;
						continue;
					}

					const existing = await provider.getTrace(traceId);
					if (existing && !canWriteTrace(existing, apiKeyId)) {
						rejectedTraces.add(traceId);
						rejected++;
						continue;
					}
					const trace = await provider.ensureTrace({
						traceId,
						apiKeyId,
						model: mapped.kind === "turn" ? (mapped.span.model ?? null) : null,
						agentType: str(resourceAttrs["service.name"]),
						startedAt: mapped.span.startedAt,
					});
					// Re-check: another user may have created the trace between the two calls.
					if (!canWriteTrace(trace, apiKeyId)) {
						rejectedTraces.add(traceId);
						rejected++;
						continue;
					}

					await provider.upsertSpan({
						...mapped.span,
						traceId,
						spanId: deterministicSpanId(traceId, mapped.kind, mapped.key),
						kind: mapped.kind,
						source: "otel",
					});
					spanCount++;
					touched.add(traceId);
				} catch (err) {
					if (isTransientDbError(err)) throw err;
					// One bad record must not fail the batch: the exporter would resend
					// all of it and hit the same record again.
					failed++;
					log.warn("OTLP logs: skipped a record: {error}", {
						error: err instanceof Error ? err.message : String(err),
					});
				}
			}
		}
	}

	for (const traceId of touched) {
		await provider.recomputeTraceTotals(traceId);
	}

	if (rejected > 0) {
		log.warn("OTLP logs: skipped {rejected} records for traces owned by another user", {
			rejected,
		});
	}

	return { spans: spanCount, traces: touched.size, rejected, failed };
}
