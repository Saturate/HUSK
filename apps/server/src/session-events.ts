import type { SessionEvent } from "@husk/contracts";

export const TOOL_INPUT_PREVIEW = 200;
const SUBAGENT_TEXT = 4000;

/** Columns for SessionEvent; the same SQL runs on SQLite and Postgres. */
export const SESSION_EVENT_COLUMNS = `span_id, parent_span_id, kind, name, tool_name, status,
	started_at, ended_at, duration_ms, model, input_tokens, output_tokens, cache_read_tokens,
	cache_create_tokens, cost_usd, exit_code, linked_trace_id,
	CASE kind
		WHEN 'prompt' THEN input_summary
		WHEN 'reply' THEN output_summary
		WHEN 'compaction' THEN COALESCE(output_summary, input_summary)
		WHEN 'subagent' THEN SUBSTR(input_summary, 1, ${SUBAGENT_TEXT})
		ELSE NULL END AS text,
	CASE WHEN kind = 'reply' OR kind = 'prompt' THEN NULL
		ELSE SUBSTR(input_summary, 1, ${TOOL_INPUT_PREVIEW}) END AS input_preview,
	CASE WHEN kind = 'tool' AND output_summary IS NOT NULL THEN 1 ELSE 0 END AS has_output`;

type Nullable<T> = T | null;

export interface SessionEventRow {
	span_id: string;
	parent_span_id: Nullable<string>;
	kind: string;
	name: string;
	tool_name: Nullable<string>;
	status: string;
	started_at: string | Date;
	ended_at: Nullable<string | Date>;
	duration_ms: Nullable<number | string>;
	model: Nullable<string>;
	input_tokens: Nullable<number | string>;
	output_tokens: Nullable<number | string>;
	cache_read_tokens: Nullable<number | string>;
	cache_create_tokens: Nullable<number | string>;
	cost_usd: Nullable<number | string>;
	exit_code: Nullable<number | string>;
	linked_trace_id: Nullable<string>;
	text: Nullable<string>;
	input_preview: Nullable<string>;
	has_output: number | string | boolean;
}

function num(v: Nullable<number | string>): number | null {
	return v === null ? null : Number(v);
}

function iso(v: string | Date): string {
	return v instanceof Date ? v.toISOString() : v;
}

export function toSessionEvent(r: SessionEventRow): SessionEvent {
	return {
		span_id: r.span_id,
		parent_span_id: r.parent_span_id,
		kind: r.kind,
		name: r.name,
		tool_name: r.tool_name,
		status: r.status,
		started_at: iso(r.started_at),
		ended_at: r.ended_at === null ? null : iso(r.ended_at),
		duration_ms: num(r.duration_ms),
		model: r.model,
		input_tokens: num(r.input_tokens),
		output_tokens: num(r.output_tokens),
		cache_read_tokens: num(r.cache_read_tokens),
		cache_create_tokens: num(r.cache_create_tokens),
		cost_usd: num(r.cost_usd),
		exit_code: num(r.exit_code),
		linked_trace_id: r.linked_trace_id,
		text: r.text,
		input_preview: r.input_preview,
		has_output: r.has_output === true || Number(r.has_output) === 1,
	};
}
