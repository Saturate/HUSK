import { deleteTracesOfKeys, getDb } from "./db.js";
import { SESSION_EVENT_COLUMNS, type SessionEventRow, toSessionEvent } from "./session-events.js";
import {
	SESSION_STATS_COLUMNS,
	type SessionStatsRow,
	type TraceTimes,
	toSessionStats,
} from "./session-stats.js";
import { type UpsertSpanParams, mergeSpan } from "./span-merge.js";
import type {
	AgentCount,
	BreakdownDimension,
	CreateSpanParams,
	DailyBreakdownRow,
	DailyCost,
	DateRangeOpts,
	ModelCost,
	ProjectCost,
	SessionEvent,
	SessionStats,
	SkillCallRow,
	SpanKind,
	SpanRow,
	SpanUpdates,
	StartTraceParams,
	TelemetryProvider,
	TitleSource,
	ToolStats,
	TraceQueryOpts,
	TraceRow,
	TraceTotals,
	UnparentedSpan,
} from "./telemetry.js";
import { idleCutoff } from "./telemetry.js";

/** SQL limiting rows to data sent with the given keys; spans are matched through their trace. */
function keyFilter(
	apiKeyIds: string[] | undefined,
	table: "traces" | "spans",
): { sql: string; params: string[] } | null {
	if (apiKeyIds === undefined) return null;
	if (apiKeyIds.length === 0) return { sql: "1 = 0", params: [] };
	const marks = apiKeyIds.map(() => "?").join(", ");
	return {
		sql:
			table === "spans"
				? `trace_id IN (SELECT trace_id FROM traces WHERE api_key_id IN (${marks}))`
				: `api_key_id IN (${marks})`,
		params: apiKeyIds,
	};
}

/** The traces column each breakdown groups by. */
const BREAKDOWN_COLUMN: Record<BreakdownDimension, string> = {
	agent: "agent_type",
	model: "model",
	project: "project",
};

/**
 * 1 for the row to use per request_id / tool_use_id: rows written before
 * deterministic span IDs share these keys with their merged counterparts.
 * Prefers the merged row (it has attributes.sources).
 */
const COPY_RANK = `ROW_NUMBER() OVER (
	PARTITION BY kind, COALESCE(
		CASE kind
			WHEN 'turn' THEN NULLIF(json_extract(attributes, '$.request_id'), '')
			WHEN 'tool' THEN NULLIF(json_extract(attributes, '$.tool_use_id'), '')
		END,
		span_id)
	ORDER BY (json_extract(attributes, '$.sources') IS NOT NULL) DESC, started_at
)`;

const TITLE_RANK: Record<TitleSource, number> = { custom: 3, ai: 2, prompt: 1 };

export class SqliteTelemetryProvider implements TelemetryProvider {
	readonly name = "sqlite";

	async init(): Promise<void> {
		// Tables created in db.ts initDb
	}

	// --- Ingest ---

	async startTrace(params: StartTraceParams): Promise<TraceRow> {
		const db = getDb();
		const id = crypto.randomUUID();

		db.query(
			`INSERT INTO traces (id, trace_id, api_key_id, project, git_branch, model, agent_type, started_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			id,
			params.traceId,
			params.apiKeyId,
			params.project ?? null,
			params.gitBranch ?? null,
			params.model ?? null,
			params.agentType ?? null,
			params.startedAt ?? new Date().toISOString(),
		);

		const row = db.query<TraceRow, [string]>("SELECT * FROM traces WHERE id = ?").get(id);
		if (!row) throw new Error("Failed to create trace");
		return row;
	}

	async endTrace(traceId: string, totals: TraceTotals): Promise<void> {
		const db = getDb();
		db.query(
			`UPDATE traces SET
				status = 'ended',
				ended_at = ?,
				total_input_tokens = COALESCE(?, total_input_tokens),
				total_output_tokens = COALESCE(?, total_output_tokens),
				total_cache_read_tokens = COALESCE(?, total_cache_read_tokens),
				total_cache_create_tokens = COALESCE(?, total_cache_create_tokens),
				total_cost_usd = COALESCE(?, total_cost_usd),
				total_turns = COALESCE(?, total_turns),
				total_tool_calls = COALESCE(?, total_tool_calls),
				total_tool_failures = COALESCE(?, total_tool_failures)
			 WHERE trace_id = ?`,
		).run(
			new Date().toISOString(),
			totals.totalInputTokens ?? null,
			totals.totalOutputTokens ?? null,
			totals.totalCacheReadTokens ?? null,
			totals.totalCacheCreateTokens ?? null,
			totals.totalCostUsd ?? null,
			totals.totalTurns ?? null,
			totals.totalToolCalls ?? null,
			totals.totalToolFailures ?? null,
			traceId,
		);

		// Update pre-aggregated daily metrics
		const trace = await this.getTrace(traceId);
		if (trace) {
			this.updateDailyMetrics(trace);
		}
	}

	private updateDailyMetrics(trace: TraceRow): void {
		const db = getDb();
		const date = trace.started_at.slice(0, 10); // YYYY-MM-DD
		const project = trace.project ?? "(unknown)";
		const model = trace.model ?? "(unknown)";

		const metrics: Array<[string, number]> = [
			["cost", trace.total_cost_usd],
			["tokens_in", trace.total_input_tokens],
			["tokens_out", trace.total_output_tokens],
			["sessions", 1],
			["turns", trace.total_turns],
			["tool_calls", trace.total_tool_calls],
			["tool_failures", trace.total_tool_failures],
		];

		const stmt = db.query(
			`INSERT INTO telemetry_metrics (id, date, api_key_id, project, model, metric_name, metric_value)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(date, api_key_id, project, model, metric_name)
			 DO UPDATE SET metric_value = metric_value + excluded.metric_value`,
		);

		for (const [name, value] of metrics) {
			if (value === 0 && name !== "sessions") continue;
			stmt.run(crypto.randomUUID(), date, trace.api_key_id, project, model, name, value);
		}
	}

	async createSpan(params: CreateSpanParams): Promise<SpanRow> {
		const db = getDb();
		const id = crypto.randomUUID();

		db.query(
			`INSERT INTO spans (id, trace_id, span_id, parent_span_id, name, kind, status, started_at, ended_at, duration_ms,
				tool_name, input_summary, exit_code, output_size, model,
				input_tokens, output_tokens, cache_read_tokens, cache_create_tokens, cost_usd, attributes, linked_trace_id)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			id,
			params.traceId,
			params.spanId,
			params.parentSpanId ?? null,
			params.name,
			params.kind,
			params.status ?? "ok",
			params.startedAt,
			params.endedAt ?? null,
			params.durationMs ?? null,
			params.toolName ?? null,
			params.inputSummary ?? null,
			params.exitCode ?? null,
			params.outputSize ?? null,
			params.model ?? null,
			params.inputTokens ?? null,
			params.outputTokens ?? null,
			params.cacheReadTokens ?? null,
			params.cacheCreateTokens ?? null,
			params.costUsd ?? null,
			params.attributes ? JSON.stringify(params.attributes) : null,
			params.linkedTraceId ?? null,
		);

		const row = db.query<SpanRow, [string]>("SELECT * FROM spans WHERE id = ?").get(id);
		if (!row) throw new Error("Failed to create span");
		return row;
	}

	async updateSpan(traceId: string, spanId: string, updates: SpanUpdates): Promise<void> {
		const db = getDb();
		const sets: string[] = [];
		const values: (string | number | null)[] = [];

		if (updates.endedAt !== undefined) {
			sets.push("ended_at = ?");
			values.push(updates.endedAt);
		}
		if (updates.durationMs !== undefined) {
			sets.push("duration_ms = ?");
			values.push(updates.durationMs);
		}
		if (updates.status !== undefined) {
			sets.push("status = ?");
			values.push(updates.status);
		}
		if (updates.exitCode !== undefined) {
			sets.push("exit_code = ?");
			values.push(updates.exitCode);
		}
		if (updates.outputSize !== undefined) {
			sets.push("output_size = ?");
			values.push(updates.outputSize);
		}
		if (updates.inputTokens !== undefined) {
			sets.push("input_tokens = ?");
			values.push(updates.inputTokens);
		}
		if (updates.outputTokens !== undefined) {
			sets.push("output_tokens = ?");
			values.push(updates.outputTokens);
		}
		if (updates.cacheReadTokens !== undefined) {
			sets.push("cache_read_tokens = ?");
			values.push(updates.cacheReadTokens);
		}
		if (updates.cacheCreateTokens !== undefined) {
			sets.push("cache_create_tokens = ?");
			values.push(updates.cacheCreateTokens);
		}
		if (updates.costUsd !== undefined) {
			sets.push("cost_usd = ?");
			values.push(updates.costUsd);
		}
		if (updates.attributes !== undefined) {
			sets.push("attributes = ?");
			values.push(JSON.stringify(updates.attributes));
		}

		if (sets.length === 0) return;

		values.push(traceId, spanId);
		db.query(`UPDATE spans SET ${sets.join(", ")} WHERE trace_id = ? AND span_id = ?`).run(
			...values,
		);
	}

	// --- Merge-safe ingest ---

	async ensureTrace(params: StartTraceParams): Promise<TraceRow> {
		const db = getDb();
		const startedAt = params.startedAt ?? null;

		return db.transaction(() => {
			const existing = db
				.query<TraceRow, [string]>("SELECT * FROM traces WHERE trace_id = ?")
				.get(params.traceId);

			if (!existing) {
				db.query(
					`INSERT INTO traces (id, trace_id, api_key_id, project, git_branch, model, agent_type, started_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
				).run(
					crypto.randomUUID(),
					params.traceId,
					params.apiKeyId,
					params.project ?? null,
					params.gitBranch ?? null,
					params.model ?? null,
					params.agentType ?? null,
					startedAt ?? new Date().toISOString(),
				);
			} else {
				db.query(
					`UPDATE traces SET
						project = COALESCE(project, $project),
						git_branch = COALESCE(git_branch, $branch),
						model = COALESCE(model, $model),
						agent_type = COALESCE(agent_type, $agent),
						started_at = CASE WHEN $started IS NOT NULL AND $started < started_at
							THEN $started ELSE started_at END
					 WHERE trace_id = $trace`,
				).run({
					$project: params.project ?? null,
					$branch: params.gitBranch ?? null,
					$model: params.model ?? null,
					$agent: params.agentType ?? null,
					$started: startedAt,
					$trace: params.traceId,
				});
			}

			const row = db
				.query<TraceRow, [string]>("SELECT * FROM traces WHERE trace_id = ?")
				.get(params.traceId);
			if (!row) throw new Error("Failed to ensure trace");
			return row;
		})();
	}

	async upsertSpan(params: UpsertSpanParams): Promise<SpanRow> {
		const db = getDb();

		return db.transaction(() => {
			const existing = db
				.query<SpanRow, [string, string]>("SELECT * FROM spans WHERE trace_id = ? AND span_id = ?")
				.get(params.traceId, params.spanId);
			const { params: m, status } = mergeSpan(existing, params);
			const values = [
				m.parentSpanId ?? null,
				m.name,
				m.kind,
				status,
				m.startedAt,
				m.endedAt ?? null,
				m.durationMs ?? null,
				m.toolName ?? null,
				m.inputSummary ?? null,
				m.outputSummary ?? null,
				m.exitCode ?? null,
				m.outputSize ?? null,
				m.model ?? null,
				m.inputTokens ?? null,
				m.outputTokens ?? null,
				m.cacheReadTokens ?? null,
				m.cacheCreateTokens ?? null,
				m.costUsd ?? null,
				m.attributes ? JSON.stringify(m.attributes) : null,
				m.linkedTraceId ?? null,
			];

			const id = existing?.id ?? crypto.randomUUID();
			if (existing) {
				db.query(
					`UPDATE spans SET parent_span_id = ?, name = ?, kind = ?, status = ?, started_at = ?,
						ended_at = ?, duration_ms = ?, tool_name = ?, input_summary = ?, output_summary = ?, exit_code = ?,
						output_size = ?, model = ?, input_tokens = ?, output_tokens = ?, cache_read_tokens = ?,
						cache_create_tokens = ?, cost_usd = ?, attributes = ?, linked_trace_id = ?
					 WHERE id = ?`,
				).run(...values, id);
			} else {
				db.query(
					`INSERT INTO spans (parent_span_id, name, kind, status, started_at, ended_at, duration_ms,
						tool_name, input_summary, output_summary, exit_code, output_size, model, input_tokens,
						output_tokens, cache_read_tokens, cache_create_tokens, cost_usd, attributes,
						linked_trace_id, id, trace_id, span_id)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				).run(...values, id, m.traceId, m.spanId);
			}

			const row = db.query<SpanRow, [string]>("SELECT * FROM spans WHERE id = ?").get(id);
			if (!row) throw new Error("Failed to upsert span");
			return row;
		})();
	}

	async setTraceTitle(traceId: string, title: string, source: TitleSource): Promise<void> {
		getDb()
			.query(
				`UPDATE traces SET title = $title, title_source = $source
				 WHERE trace_id = $t AND (title IS NULL OR CASE title_source WHEN 'custom' THEN 3 WHEN 'ai' THEN 2 WHEN 'prompt' THEN 1 ELSE 0 END < $rank
					OR (CASE title_source WHEN 'custom' THEN 3 WHEN 'ai' THEN 2 WHEN 'prompt' THEN 1 ELSE 0 END = $rank AND $source != 'prompt'))`,
			)
			.run({ $t: traceId, $title: title, $source: source, $rank: TITLE_RANK[source] });
	}

	async sessionStats(traceIds: string[]): Promise<SessionStats[]> {
		if (traceIds.length === 0) return [];
		const marks = traceIds.map(() => "?").join(", ");
		const db = getDb();
		const rows = db
			.query<SessionStatsRow, string[]>(
				`SELECT ${SESSION_STATS_COLUMNS} FROM spans WHERE trace_id IN (${marks}) GROUP BY trace_id`,
			)
			.all(...traceIds);
		const traces = db
			.query<TraceTimes, string[]>(
				`SELECT trace_id, started_at, ended_at FROM traces WHERE trace_id IN (${marks})`,
			)
			.all(...traceIds);
		const byId = new Map(rows.map((r) => [r.trace_id, r]));
		const times = new Map(traces.map((t) => [t.trace_id, t]));
		return traceIds.map((id) => toSessionStats(id, byId.get(id), times.get(id)));
	}

	async sessionEvents(
		traceId: string,
	): Promise<{ events: SessionEvent[]; notificationCount: number }> {
		const db = getDb();
		const rows = db
			.query<SessionEventRow, [string]>(
				`SELECT ${SESSION_EVENT_COLUMNS} FROM spans
				 WHERE rowid IN (
					SELECT id FROM (
						SELECT rowid AS id, ${COPY_RANK} AS copy FROM spans
						WHERE trace_id = ? AND kind != 'notification'
					) WHERE copy = 1
				 ) ORDER BY started_at ASC, rowid ASC`,
			)
			.all(traceId);
		const notes = db
			.query<{ n: number }, [string]>(
				"SELECT COUNT(*) AS n FROM spans WHERE trace_id = ? AND kind = 'notification'",
			)
			.get(traceId);
		return { events: rows.map(toSessionEvent), notificationCount: notes?.n ?? 0 };
	}

	async recentEvents(traceIds: string[], limit: number): Promise<Map<string, SessionEvent[]>> {
		const newest = getDb().query<SessionEventRow, [string, number]>(
			`SELECT ${SESSION_EVENT_COLUMNS} FROM spans
			 WHERE trace_id = ? AND kind != 'notification' ORDER BY started_at DESC, rowid DESC LIMIT ?`,
		);
		return new Map(traceIds.map((id) => [id, newest.all(id, limit).map(toSessionEvent)]));
	}

	async unparentedSpans(traceId: string, until: string): Promise<UnparentedSpan[]> {
		return getDb()
			.query<UnparentedSpan, [string, string]>(
				`SELECT span_id, kind, name, started_at FROM spans
				 WHERE trace_id = ? AND started_at <= ?
				   AND parent_span_id IS NULL AND kind IN ('tool', 'reply')
				 ORDER BY started_at`,
			)
			.all(traceId, until);
	}

	async deleteTraces(apiKeyIds: string[]): Promise<void> {
		deleteTracesOfKeys(apiKeyIds);
	}

	async getSpan(traceId: string, spanId: string): Promise<SpanRow | null> {
		return (
			getDb()
				.query<SpanRow, [string, string]>("SELECT * FROM spans WHERE trace_id = ? AND span_id = ?")
				.get(traceId, spanId) ?? null
		);
	}

	async getSpanTraceIds(spanId: string): Promise<string[]> {
		return getDb()
			.query<{ trace_id: string }, [string]>(
				"SELECT DISTINCT trace_id FROM spans WHERE span_id = ?",
			)
			.all(spanId)
			.map((r) => r.trace_id);
	}

	async recomputeTraceTotals(traceId: string): Promise<void> {
		getDb()
			.query(
				`WITH ranked AS (
					SELECT kind, status, model, started_at, input_tokens, output_tokens,
						cache_read_tokens, cache_create_tokens, cost_usd,
						${COPY_RANK} AS rn
					FROM spans WHERE trace_id = $t AND kind IN ('turn', 'tool')
				),
				s AS (SELECT * FROM ranked WHERE rn = 1)
				UPDATE traces SET
					total_turns = (SELECT COUNT(*) FROM s WHERE kind = 'turn'),
					total_input_tokens = (SELECT COALESCE(SUM(input_tokens), 0) FROM s WHERE kind = 'turn'),
					total_output_tokens = (SELECT COALESCE(SUM(output_tokens), 0) FROM s WHERE kind = 'turn'),
					total_cache_read_tokens = (SELECT COALESCE(SUM(cache_read_tokens), 0) FROM s WHERE kind = 'turn'),
					total_cache_create_tokens = (SELECT COALESCE(SUM(cache_create_tokens), 0) FROM s WHERE kind = 'turn'),
					total_cost_usd = (SELECT COALESCE(SUM(cost_usd), 0) FROM s WHERE kind = 'turn'),
					total_tool_calls = (SELECT COUNT(*) FROM s WHERE kind = 'tool'),
					total_tool_failures = (SELECT COUNT(*) FROM s WHERE kind = 'tool' AND status = 'error'),
					model = COALESCE((SELECT model FROM s WHERE kind = 'turn' AND model IS NOT NULL
						ORDER BY started_at DESC LIMIT 1), model)
				 WHERE trace_id = $t`,
			)
			.run({ $t: traceId });
		getDb()
			.query(
				`UPDATE traces SET
					status = CASE WHEN a.last < $cutoff THEN 'ended' ELSE 'active' END,
					ended_at = CASE WHEN a.last < $cutoff THEN a.last ELSE NULL END
				 FROM (SELECT MAX(COALESCE(ended_at, started_at)) AS last FROM spans WHERE trace_id = $t) a
				 WHERE traces.trace_id = $t AND a.last IS NOT NULL`,
			)
			.run({ $t: traceId, $cutoff: idleCutoff() });
	}

	async endIdleTraces(cutoff: string): Promise<number> {
		return getDb()
			.query(
				`UPDATE traces SET status = 'ended', ended_at = COALESCE(
					(SELECT MAX(COALESCE(s.ended_at, s.started_at)) FROM spans s WHERE s.trace_id = traces.trace_id),
					traces.started_at)
				 WHERE status = 'active' AND COALESCE(
					(SELECT MAX(COALESCE(s.ended_at, s.started_at)) FROM spans s WHERE s.trace_id = traces.trace_id),
					traces.started_at) < $cutoff`,
			)
			.run({ $cutoff: cutoff }).changes;
	}

	// --- Query ---

	async getTrace(traceId: string): Promise<TraceRow | null> {
		return (
			getDb().query<TraceRow, [string]>("SELECT * FROM traces WHERE trace_id = ?").get(traceId) ??
			null
		);
	}

	async listTraces(opts: TraceQueryOpts): Promise<TraceRow[]> {
		const conditions: string[] = [];
		const params: (string | number)[] = [];

		if (opts.from) {
			conditions.push("started_at >= ?");
			params.push(opts.from);
		}
		if (opts.to) {
			conditions.push("started_at <= ?");
			params.push(opts.to);
		}
		if (opts.apiKeyId) {
			conditions.push("api_key_id = ?");
			params.push(opts.apiKeyId);
		}
		if (opts.project) {
			conditions.push("project = ?");
			params.push(opts.project);
		}
		if (opts.status) {
			conditions.push("status = ?");
			params.push(opts.status);
		}
		if (opts.model) {
			conditions.push("model = ?");
			params.push(opts.model);
		}
		const keys = keyFilter(opts.apiKeyIds, "traces");
		if (keys) {
			conditions.push(keys.sql);
			params.push(...keys.params);
		}
		if (opts.agent) {
			conditions.push("agent_type = ?");
			params.push(opts.agent);
		}
		if (opts.touchedSince) {
			conditions.push("(status = 'active' OR started_at >= ? OR ended_at >= ?)");
			params.push(opts.touchedSince, opts.touchedSince);
		}
		if (opts.q) {
			const matches = this.tracesMatchingInAnyAlphabet(opts.q);
			conditions.push("trace_id IN (SELECT value FROM json_each(?))");
			params.push(JSON.stringify(matches));
		}

		const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		const limit = Math.min(opts.limit ?? 50, 200);
		const offset = opts.offset ?? 0;
		params.push(limit, offset);

		return getDb()
			.query<TraceRow, (string | number)[]>(
				`SELECT * FROM traces ${where} ORDER BY started_at DESC LIMIT ? OFFSET ?`,
			)
			.all(...params);
	}

	private tracesMatchingInAnyAlphabet(text: string): string[] {
		const wanted = text.toLowerCase();
		return getDb()
			.query<{ trace_id: string; title: string | null; project: string | null }, []>(
				"SELECT trace_id, title, project FROM traces WHERE title IS NOT NULL OR project IS NOT NULL",
			)
			.all()
			.filter((t) => [t.title, t.project].some((name) => name?.toLowerCase().includes(wanted)))
			.map((t) => t.trace_id);
	}

	async getSpansForTrace(traceId: string, kind?: SpanKind): Promise<SpanRow[]> {
		if (kind) {
			return getDb()
				.query<SpanRow, [string, string]>(
					"SELECT * FROM spans WHERE trace_id = ? AND kind = ? ORDER BY started_at ASC",
				)
				.all(traceId, kind);
		}
		return getDb()
			.query<SpanRow, [string]>("SELECT * FROM spans WHERE trace_id = ? ORDER BY started_at ASC")
			.all(traceId);
	}

	// --- Aggregation ---

	async skillCalls(opts: { apiKeyIds?: string[]; from: string }): Promise<SkillCallRow[]> {
		const keys = keyFilter(opts.apiKeyIds, "spans");
		return getDb()
			.query<SkillCallRow, string[]>(
				`SELECT trace_id, kind, input_summary, status, started_at FROM spans
				 WHERE ((kind = 'tool' AND tool_name IN ('Skill', 'skill')) OR (kind = 'prompt' AND input_summary LIKE '%<command-name>%'))
				   AND input_summary IS NOT NULL AND started_at >= ? ${keys ? `AND ${keys.sql}` : ""}`,
			)
			.all(opts.from, ...(keys?.params ?? []));
	}

	async agentCounts(opts: Pick<DateRangeOpts, "apiKeyIds"> = {}): Promise<AgentCount[]> {
		const keys = keyFilter(opts.apiKeyIds, "traces");
		return getDb()
			.query<AgentCount, string[]>(
				`SELECT agent_type, COUNT(*) as session_count
				 FROM traces WHERE agent_type IS NOT NULL ${keys ? `AND ${keys.sql}` : ""}
				 GROUP BY agent_type ORDER BY session_count DESC, agent_type`,
			)
			.all(...(keys?.params ?? []));
	}

	async costByProject(opts: DateRangeOpts): Promise<ProjectCost[]> {
		const { where, params } = this.buildDateFilter(opts, "started_at");
		return getDb()
			.query<ProjectCost, (string | number)[]>(
				`SELECT
					COALESCE(project, '(unknown)') as project,
					SUM(total_cost_usd) as total_cost_usd,
					COUNT(*) as session_count,
					SUM(total_turns) as total_turns,
					MAX(started_at) as last_active
				 FROM traces
				 ${where}
				 GROUP BY project
				 ORDER BY total_cost_usd DESC`,
			)
			.all(...params);
	}

	async costByModel(opts: DateRangeOpts): Promise<ModelCost[]> {
		const { where, params } = this.buildDateFilter(opts, "started_at");
		return getDb()
			.query<ModelCost, (string | number)[]>(
				`SELECT
					COALESCE(model, '(unknown)') as model,
					SUM(total_cost_usd) as total_cost_usd,
					SUM(total_input_tokens) as total_input_tokens,
					SUM(total_output_tokens) as total_output_tokens,
					COUNT(*) as session_count
				 FROM traces
				 ${where}
				 GROUP BY model
				 ORDER BY total_cost_usd DESC`,
			)
			.all(...params);
	}

	async costByDay(opts: DateRangeOpts): Promise<DailyCost[]> {
		const { where, params } = this.buildDateFilter(opts, "started_at");
		return getDb()
			.query<DailyCost, (string | number)[]>(
				`SELECT
					date(started_at) as date,
					SUM(total_cost_usd) as total_cost_usd,
					COUNT(*) as session_count,
					SUM(total_turns) as total_turns
				 FROM traces
				 ${where}
				 GROUP BY date(started_at)
				 ORDER BY date ASC`,
			)
			.all(...params);
	}

	async dailyBreakdown(opts: DateRangeOpts, by: BreakdownDimension): Promise<DailyBreakdownRow[]> {
		const { where, params } = this.buildDateFilter(opts, "started_at");
		const column = BREAKDOWN_COLUMN[by];
		return getDb()
			.query<DailyBreakdownRow, (string | number)[]>(
				`SELECT
					date(started_at) as date,
					COALESCE(${column}, 'unknown') as key,
					SUM(total_cost_usd) as cost_usd,
					COUNT(*) as sessions,
					SUM(total_input_tokens) as input_tokens,
					SUM(total_output_tokens) as output_tokens,
					SUM(total_cache_read_tokens) as cache_read_tokens,
					SUM(total_cache_create_tokens) as cache_create_tokens
				 FROM traces
				 ${where}
				 GROUP BY date(started_at), COALESCE(${column}, 'unknown')
				 ORDER BY date ASC, key ASC`,
			)
			.all(...params);
	}

	async toolUsageStats(opts: DateRangeOpts): Promise<ToolStats[]> {
		const { where, params } = this.buildDateFilter(opts, "started_at", "spans");
		const kindCondition = where ? " AND kind = 'tool'" : "WHERE kind = 'tool'";

		return getDb()
			.query<ToolStats, (string | number)[]>(
				`SELECT
					tool_name,
					COUNT(*) as call_count,
					SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as failure_count,
					ROUND(CAST(SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS REAL) / COUNT(*), 4) as failure_rate,
					ROUND(AVG(duration_ms), 1) as avg_duration_ms,
					COALESCE(duration_ms, 0) as p95_duration_ms
				 FROM spans
				 ${where}${kindCondition}
				 AND tool_name IS NOT NULL
				 GROUP BY tool_name
				 ORDER BY call_count DESC`,
			)
			.all(...params);
	}

	async modelDetails(opts: DateRangeOpts): Promise<import("./telemetry.js").ModelDetail[]> {
		const { where, params } = this.buildDateFilter(opts, "started_at");
		const havingClause = where ? " HAVING SUM(total_turns) > 0" : "HAVING SUM(total_turns) > 0";
		return getDb()
			.query<import("./telemetry.js").ModelDetail, (string | number)[]>(
				`SELECT
					COALESCE(model, '(unknown)') as model,
					COUNT(*) as session_count,
					SUM(total_turns) as total_turns,
					SUM(total_input_tokens) as total_input_tokens,
					SUM(total_output_tokens) as total_output_tokens,
					SUM(total_cache_read_tokens) as total_cache_read_tokens,
					SUM(total_cache_create_tokens) as total_cache_create_tokens,
					SUM(total_cost_usd) as total_cost_usd,
					ROUND(CAST(SUM(total_output_tokens) AS REAL) / SUM(total_turns), 0) as avg_output_per_turn,
					ROUND(CAST(SUM(total_input_tokens) AS REAL) / SUM(total_turns), 0) as avg_input_per_turn,
					ROUND(SUM(total_cost_usd) / SUM(total_turns), 4) as avg_cost_per_turn,
					ROUND(CAST(SUM(total_cache_read_tokens) AS REAL) / NULLIF(SUM(total_cache_read_tokens) + SUM(total_cache_create_tokens) + SUM(total_input_tokens), 0), 4) as cache_hit_rate
				 FROM traces
				 ${where}
				 GROUP BY model
				 ${havingClause}
				 ORDER BY total_cost_usd DESC`,
			)
			.all(...params);
	}

	async healthy(): Promise<boolean> {
		try {
			getDb().query("SELECT 1 FROM traces LIMIT 1").get();
			return true;
		} catch {
			return false;
		}
	}

	// --- Helpers ---

	private buildDateFilter(
		opts: DateRangeOpts,
		column: string,
		table: "traces" | "spans" = "traces",
	): { where: string; params: (string | number)[] } {
		const conditions: string[] = [];
		const params: (string | number)[] = [];
		const keys = keyFilter(opts.apiKeyIds, table);
		if (keys) {
			conditions.push(keys.sql);
			params.push(...keys.params);
		}

		if (opts.from) {
			conditions.push(`${column} >= ?`);
			params.push(opts.from);
		}
		if (opts.to) {
			conditions.push(`${column} <= ?`);
			params.push(opts.to);
		}
		if (opts.apiKeyId) {
			conditions.push("api_key_id = ?");
			params.push(opts.apiKeyId);
		}
		if (opts.project) {
			conditions.push("project = ?");
			params.push(opts.project);
		}

		return {
			where: conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "",
			params,
		};
	}
}
