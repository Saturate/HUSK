import type { SessionStats } from "@husk/contracts";

export interface SessionStatsRow {
	trace_id: string;
	error_count: number | string | null;
	subagent_count: number | string | null;
	compaction_count: number | string | null;
	context_peak_tokens: number | string | null;
	last_activity_at: string | Date | null;
}

export interface TraceTimes {
	trace_id: string;
	started_at: string | Date;
	ended_at: string | Date | null;
}

function iso(value: string | Date | null | undefined): string | null {
	if (value === null || value === undefined) return null;
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Merges span aggregates with the trace's own times; a trace without spans gets zeros. */
export function toSessionStats(
	traceId: string,
	row: SessionStatsRow | undefined,
	trace: TraceTimes | undefined,
): SessionStats {
	const times = [row?.last_activity_at, trace?.ended_at, trace?.started_at].flatMap((t) => {
		const value = iso(t);
		return value === null ? [] : [value];
	});
	return {
		trace_id: traceId,
		error_count: Number(row?.error_count ?? 0),
		subagent_count: Number(row?.subagent_count ?? 0),
		compaction_count: Number(row?.compaction_count ?? 0),
		context_peak_tokens: Number(row?.context_peak_tokens ?? 0),
		last_activity_at: times.sort().at(-1) ?? new Date(0).toISOString(),
	};
}

/** Escapes LIKE wildcards so a search for "50%" matches the text, not everything. */
export function escapeLike(text: string): string {
	return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export const SESSION_STATS_COLUMNS = `trace_id,
	SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error_count,
	SUM(CASE WHEN kind = 'subagent' THEN 1 ELSE 0 END) AS subagent_count,
	SUM(CASE WHEN kind = 'compaction' THEN 1 ELSE 0 END) AS compaction_count,
	MAX(CASE WHEN kind = 'turn'
		THEN COALESCE(input_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_create_tokens, 0)
		ELSE 0 END) AS context_peak_tokens,
	MAX(COALESCE(ended_at, started_at)) AS last_activity_at`;
