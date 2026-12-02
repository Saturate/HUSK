import type { CreateSpanParams, SpanRow } from "./telemetry.js";

export const SPAN_SOURCES = ["otel", "transcript", "statusline", "api"] as const;
export type SpanSource = (typeof SPAN_SOURCES)[number];

export interface UpsertSpanParams extends CreateSpanParams {
	source: SpanSource;
	status?: "ok" | "error";
}

type MergeField = Exclude<keyof CreateSpanParams, "traceId" | "spanId" | "kind" | "attributes">;

/**
 * Which source wins when both report a value. OTel carries what the tool
 * measured itself (billed cost, latency, per-request token counts); the
 * session log carries structure and content. Fields not listed keep the
 * first non-null value.
 */
const PREFERRED_SOURCE: Partial<Record<MergeField, SpanSource>> = {
	costUsd: "otel",
	durationMs: "otel",
	inputTokens: "otel",
	outputTokens: "otel",
	cacheReadTokens: "otel",
	cacheCreateTokens: "otel",
	name: "transcript",
	parentSpanId: "transcript",
	startedAt: "transcript",
	endedAt: "transcript",
	inputSummary: "transcript",
	outputSize: "transcript",
	exitCode: "transcript",
};

const ROW_FIELD: Record<MergeField, keyof SpanRow> = {
	parentSpanId: "parent_span_id",
	name: "name",
	startedAt: "started_at",
	endedAt: "ended_at",
	durationMs: "duration_ms",
	toolName: "tool_name",
	inputSummary: "input_summary",
	exitCode: "exit_code",
	outputSize: "output_size",
	model: "model",
	inputTokens: "input_tokens",
	outputTokens: "output_tokens",
	cacheReadTokens: "cache_read_tokens",
	cacheCreateTokens: "cache_create_tokens",
	costUsd: "cost_usd",
	linkedTraceId: "linked_trace_id",
};

const MERGE_FIELDS = Object.keys(ROW_FIELD) as MergeField[];

function parseAttributes(raw: string | null): Record<string, unknown> {
	if (!raw) return {};
	try {
		const parsed: unknown = JSON.parse(raw);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? { ...parsed }
			: {};
	} catch {
		return {};
	}
}

function sourcesOf(attrs: Record<string, unknown>): string[] {
	const value = attrs.sources;
	return Array.isArray(value) ? value.filter((s): s is string => typeof s === "string") : [];
}

/** A source that lacks a field must not erase what another source recorded. */
function definedOnly(attrs: Record<string, unknown> | null | undefined): Record<string, unknown> {
	if (!attrs) return {};
	return Object.fromEntries(Object.entries(attrs).filter(([, v]) => v !== undefined && v !== null));
}

export interface MergedSpan {
	params: CreateSpanParams;
	status: string;
}

/** Combine an existing span row with an incoming observation of the same span. */
export function mergeSpan(existing: SpanRow | null, incoming: UpsertSpanParams): MergedSpan {
	if (!existing) {
		const { source, status, ...params } = incoming;
		return {
			params: { ...params, attributes: { ...definedOnly(params.attributes), sources: [source] } },
			status: status ?? "ok",
		};
	}

	const merged: CreateSpanParams = {
		traceId: existing.trace_id,
		spanId: existing.span_id,
		kind: incoming.kind,
		name: existing.name,
		startedAt: existing.started_at,
	};

	for (const field of MERGE_FIELDS) {
		const current = existing[ROW_FIELD[field]] ?? null;
		const next = incoming[field] ?? null;
		const preferIncoming = PREFERRED_SOURCE[field] === incoming.source;
		const value = next !== null && (current === null || preferIncoming) ? next : current;
		Object.assign(merged, { [field]: value });
	}

	const currentAttrs = parseAttributes(existing.attributes);
	const sources = [...new Set([...sourcesOf(currentAttrs), incoming.source])];
	merged.attributes = { ...currentAttrs, ...definedOnly(incoming.attributes), sources };

	// Any source reporting a failure marks the span failed; "ok" never clears it.
	const status =
		existing.status === "error" || incoming.status === "error" ? "error" : existing.status;
	return { params: merged, status };
}
