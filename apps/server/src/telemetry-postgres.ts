import { SESSION_EVENT_COLUMNS, type SessionEventRow, toSessionEvent } from "./session-events.js";
import {
	SESSION_STATS_COLUMNS,
	type SessionStatsRow,
	type TraceTimes,
	escapeLike,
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

// biome-ignore lint/suspicious/noExplicitAny: postgres.js types loaded dynamically
type Sql = any;

/** Rows sent with the key ids in parameter $n (a text[]); spans are matched through their trace. */
function pgKeyFilter(table: "traces" | "spans", n: number): string {
	return table === "spans"
		? `trace_id IN (SELECT trace_id FROM traces WHERE api_key_id = ANY($${n}::text[]))`
		: `api_key_id = ANY($${n}::text[])`;
}

/** The traces column each breakdown groups by. */
const BREAKDOWN_COLUMN: Record<BreakdownDimension, string> = {
	agent: "agent_type",
	model: "model",
	project: "project",
};

const TITLE_RANK: Record<TitleSource, number> = { custom: 3, ai: 2, prompt: 1 };

const TEXT_OID = 25;

function withoutNul(value: unknown): string {
	return String(value).replaceAll("\u0000", "");
}

const UNSTORABLE_ESCAPE = "(?<!\\\\)((?:\\\\\\\\)*)\\\\u(?:0000|d[89a-f][0-9a-f]{2})";

function toJsonb(value: Record<string, unknown> | null | undefined): string | null {
	return value ? JSON.stringify(value).replace(new RegExp(UNSTORABLE_ESCAPE, "g"), "$1") : null;
}

const COPY_RANK = `ROW_NUMBER() OVER (
	PARTITION BY kind, COALESCE(
		CASE kind
			WHEN 'turn' THEN NULLIF(attributes->>'request_id', '')
			WHEN 'tool' THEN NULLIF(attributes->>'tool_use_id', '')
		END,
		span_id)
	ORDER BY COALESCE(attributes ? 'sources', false) DESC, started_at
)`;

function titleSource(value: unknown): TitleSource | null {
	return value === "custom" || value === "ai" || value === "prompt" ? value : null;
}

export class PostgresTelemetryProvider implements TelemetryProvider {
	readonly name = "postgres";
	private sql!: Sql;

	async init(): Promise<void> {
		const url = process.env.HUSK_TELEMETRY_URL;
		if (!url) throw new Error("HUSK_TELEMETRY_URL is required for postgres telemetry backend");

		// Dynamic import — postgres package must be installed: bun add postgres
		// @ts-expect-error -- postgres is an optional peer dependency, only needed when telemetry.backend = "postgres"
		const mod = await import("postgres");
		const postgres = mod.default ?? mod;
		this.sql = postgres(url, {
			types: { text: { to: TEXT_OID, from: [TEXT_OID], serialize: withoutNul, parse: String } },
		});

		await this.sql`SELECT 1`;
		await this.createTables();
	}

	private async createTables(): Promise<void> {
		await this.sql`
			CREATE TABLE IF NOT EXISTS traces (
				id TEXT PRIMARY KEY,
				trace_id TEXT NOT NULL UNIQUE,
				api_key_id TEXT NOT NULL,
				project TEXT,
				git_branch TEXT,
				model TEXT,
				agent_type TEXT,
				status TEXT NOT NULL DEFAULT 'active',
				started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
				ended_at TIMESTAMPTZ,
				total_input_tokens BIGINT DEFAULT 0,
				total_output_tokens BIGINT DEFAULT 0,
				total_cache_read_tokens BIGINT DEFAULT 0,
				total_cache_create_tokens BIGINT DEFAULT 0,
				total_cost_usd DOUBLE PRECISION DEFAULT 0,
				total_turns INTEGER DEFAULT 0,
				total_tool_calls INTEGER DEFAULT 0,
				total_tool_failures INTEGER DEFAULT 0,
				summary TEXT,
				last_compressed_at TIMESTAMPTZ
			)
		`;
		await this.sql`CREATE INDEX IF NOT EXISTS idx_traces_api_key ON traces(api_key_id)`;
		await this.sql`CREATE INDEX IF NOT EXISTS idx_traces_project ON traces(project)`;
		await this.sql`CREATE INDEX IF NOT EXISTS idx_traces_started ON traces(started_at)`;

		await this.sql`
			CREATE TABLE IF NOT EXISTS spans (
				id TEXT PRIMARY KEY,
				trace_id TEXT NOT NULL REFERENCES traces(trace_id),
				span_id TEXT NOT NULL,
				parent_span_id TEXT,
				name TEXT NOT NULL,
				kind TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'ok',
				started_at TIMESTAMPTZ NOT NULL,
				ended_at TIMESTAMPTZ,
				duration_ms INTEGER,
				tool_name TEXT,
				input_summary TEXT,
				exit_code INTEGER,
				output_size INTEGER,
				model TEXT,
				input_tokens BIGINT,
				output_tokens BIGINT,
				cache_read_tokens BIGINT,
				cache_create_tokens BIGINT,
				cost_usd DOUBLE PRECISION,
				attributes JSONB,
				linked_trace_id TEXT
			)
		`;
		await this.sql`ALTER TABLE spans ADD COLUMN IF NOT EXISTS output_summary TEXT`;
		await this.sql`ALTER TABLE traces ADD COLUMN IF NOT EXISTS title TEXT`;
		await this.sql`ALTER TABLE traces ADD COLUMN IF NOT EXISTS title_source TEXT`;
		await this.sql`CREATE INDEX IF NOT EXISTS idx_spans_trace ON spans(trace_id)`;
		await this.sql`CREATE INDEX IF NOT EXISTS idx_spans_parent ON spans(parent_span_id)`;
		await this.sql`CREATE INDEX IF NOT EXISTS idx_spans_kind ON spans(kind)`;
		await this
			.sql`CREATE INDEX IF NOT EXISTS idx_spans_tool ON spans(tool_name) WHERE tool_name IS NOT NULL`;
		await this.sql`CREATE INDEX IF NOT EXISTS idx_spans_started ON spans(started_at)`;
		// Same rule as SQLite: only when no duplicates exist yet, so older
		// databases aren't rewritten; upserts stay correct without it.
		const dup = await this.sql`
			SELECT 1 FROM spans GROUP BY trace_id, span_id HAVING COUNT(*) > 1 LIMIT 1
		`;
		if (dup.length === 0) {
			await this
				.sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_spans_trace_span ON spans(trace_id, span_id)`;
		}

		await this
			.sql`CREATE INDEX IF NOT EXISTS idx_spans_activity ON spans(trace_id, started_at, ended_at, kind, status, input_tokens, cache_read_tokens, cache_create_tokens)`;
		await this
			.sql`CREATE INDEX IF NOT EXISTS idx_spans_unparented ON spans(trace_id, started_at) WHERE parent_span_id IS NULL AND kind IN ('tool', 'reply')`;
		await this.unwrapStringAttributes();

		await this.sql`
			CREATE TABLE IF NOT EXISTS telemetry_metrics (
				id TEXT PRIMARY KEY,
				date DATE NOT NULL,
				api_key_id TEXT NOT NULL,
				project TEXT,
				model TEXT,
				metric_name TEXT NOT NULL,
				metric_value DOUBLE PRECISION NOT NULL DEFAULT 0,
				UNIQUE(date, api_key_id, project, model, metric_name)
			)
		`;
		await this.sql`CREATE INDEX IF NOT EXISTS idx_metrics_date ON telemetry_metrics(date)`;
		await this.sql`CREATE INDEX IF NOT EXISTS idx_metrics_project ON telemetry_metrics(project)`;
	}

	private async unwrapStringAttributes(): Promise<void> {
		await this.sql`
			UPDATE spans
			SET attributes = regexp_replace(attributes #>> '{}', ${UNSTORABLE_ESCAPE}, '\\1', 'g')::jsonb
			WHERE jsonb_typeof(attributes) = 'string'
		`;
	}

	// --- Ingest ---

	async startTrace(params: StartTraceParams): Promise<TraceRow> {
		const id = crypto.randomUUID();
		const rows = await this.sql<TraceRow[]>`
			INSERT INTO traces (id, trace_id, api_key_id, project, git_branch, model, agent_type, started_at)
			VALUES (${id}, ${params.traceId}, ${params.apiKeyId}, ${params.project ?? null},
				${params.gitBranch ?? null}, ${params.model ?? null}, ${params.agentType ?? null},
				${params.startedAt ?? new Date().toISOString()})
			RETURNING *
		`;
		return this.normalizeTrace(rows[0] as Record<string, unknown>);
	}

	async endTrace(traceId: string, totals: TraceTotals): Promise<void> {
		await this.sql`
			UPDATE traces SET
				status = 'ended',
				ended_at = NOW(),
				total_input_tokens = COALESCE(${totals.totalInputTokens ?? null}, total_input_tokens),
				total_output_tokens = COALESCE(${totals.totalOutputTokens ?? null}, total_output_tokens),
				total_cache_read_tokens = COALESCE(${totals.totalCacheReadTokens ?? null}, total_cache_read_tokens),
				total_cache_create_tokens = COALESCE(${totals.totalCacheCreateTokens ?? null}, total_cache_create_tokens),
				total_cost_usd = COALESCE(${totals.totalCostUsd ?? null}, total_cost_usd),
				total_turns = COALESCE(${totals.totalTurns ?? null}, total_turns),
				total_tool_calls = COALESCE(${totals.totalToolCalls ?? null}, total_tool_calls),
				total_tool_failures = COALESCE(${totals.totalToolFailures ?? null}, total_tool_failures)
			WHERE trace_id = ${traceId}
		`;

		const trace = await this.getTrace(traceId);
		if (trace) await this.updateDailyMetrics(trace);
	}

	private async updateDailyMetrics(trace: TraceRow): Promise<void> {
		const date = trace.started_at.slice(0, 10);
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

		for (const [name, value] of metrics) {
			if (value === 0 && name !== "sessions") continue;
			await this.sql`
				INSERT INTO telemetry_metrics (id, date, api_key_id, project, model, metric_name, metric_value)
				VALUES (${crypto.randomUUID()}, ${date}, ${trace.api_key_id}, ${project}, ${model}, ${name}, ${value})
				ON CONFLICT (date, api_key_id, project, model, metric_name)
				DO UPDATE SET metric_value = telemetry_metrics.metric_value + EXCLUDED.metric_value
			`;
		}
	}

	async createSpan(params: CreateSpanParams): Promise<SpanRow> {
		const id = crypto.randomUUID();
		const attrs = toJsonb(params.attributes);

		const rows = await this.sql<SpanRow[]>`
			INSERT INTO spans (id, trace_id, span_id, parent_span_id, name, kind, status, started_at, ended_at,
				duration_ms, tool_name, input_summary, exit_code, output_size, model,
				input_tokens, output_tokens, cache_read_tokens, cache_create_tokens, cost_usd,
				attributes, linked_trace_id)
			VALUES (${id}, ${params.traceId}, ${params.spanId}, ${params.parentSpanId ?? null},
				${params.name}, ${params.kind}, ${params.status ?? "ok"}, ${params.startedAt}, ${params.endedAt ?? null},
				${params.durationMs ?? null}, ${params.toolName ?? null}, ${params.inputSummary ?? null},
				${params.exitCode ?? null}, ${params.outputSize ?? null}, ${params.model ?? null},
				${params.inputTokens ?? null}, ${params.outputTokens ?? null},
				${params.cacheReadTokens ?? null}, ${params.cacheCreateTokens ?? null},
				${params.costUsd ?? null}, ${attrs}::text::jsonb, ${params.linkedTraceId ?? null})
			ON CONFLICT DO NOTHING
			RETURNING *
		`;
		const row = rows[0];
		// Already stored (unique (trace_id, span_id)): report it the way SQLite does.
		if (!row) throw Object.assign(new Error("span already exists"), { code: "23505" });
		return this.normalizeSpan(row as Record<string, unknown>);
	}

	async updateSpan(traceId: string, spanId: string, updates: SpanUpdates): Promise<void> {
		const sets: string[] = [];
		const values: Record<string, unknown> = {};

		if (updates.endedAt !== undefined) {
			sets.push("ended_at = ${endedAt}");
			values.endedAt = updates.endedAt;
		}
		if (updates.durationMs !== undefined) {
			sets.push("duration_ms = ${durationMs}");
			values.durationMs = updates.durationMs;
		}
		if (updates.status !== undefined) {
			sets.push("status = ${status}");
			values.status = updates.status;
		}
		if (updates.exitCode !== undefined) {
			sets.push("exit_code = ${exitCode}");
			values.exitCode = updates.exitCode;
		}
		if (updates.outputSize !== undefined) {
			sets.push("output_size = ${outputSize}");
			values.outputSize = updates.outputSize;
		}
		if (updates.inputTokens !== undefined) {
			sets.push("input_tokens = ${inputTokens}");
			values.inputTokens = updates.inputTokens;
		}
		if (updates.outputTokens !== undefined) {
			sets.push("output_tokens = ${outputTokens}");
			values.outputTokens = updates.outputTokens;
		}
		if (updates.cacheReadTokens !== undefined) {
			sets.push("cache_read_tokens = ${cacheReadTokens}");
			values.cacheReadTokens = updates.cacheReadTokens;
		}
		if (updates.cacheCreateTokens !== undefined) {
			sets.push("cache_create_tokens = ${cacheCreateTokens}");
			values.cacheCreateTokens = updates.cacheCreateTokens;
		}
		if (updates.costUsd !== undefined) {
			sets.push("cost_usd = ${costUsd}");
			values.costUsd = updates.costUsd;
		}
		if (updates.attributes !== undefined) {
			sets.push("attributes = ${attrs}::text::jsonb");
			values.attrs = toJsonb(updates.attributes);
		}

		if (sets.length === 0) return;

		// postgres.js tagged template doesn't support dynamic SET clauses easily,
		// so we use unsafe for the SET part but parameterize the WHERE
		await this.sql.unsafe(
			`UPDATE spans SET ${sets.map((s) => s.replace(/\$\{(\w+)\}/g, (_, k) => `$${Object.keys(values).indexOf(k) + 1}`)).join(", ")} WHERE trace_id = $${Object.keys(values).length + 1} AND span_id = $${Object.keys(values).length + 2}`,
			[...Object.values(values), traceId, spanId],
		);
	}

	// --- Merge-safe ingest ---

	async ensureTrace(params: StartTraceParams): Promise<TraceRow> {
		const startedAt = params.startedAt ?? null;
		const rows = await this.sql<Record<string, unknown>[]>`
			INSERT INTO traces (id, trace_id, api_key_id, project, git_branch, model, agent_type, started_at)
			VALUES (${crypto.randomUUID()}, ${params.traceId}, ${params.apiKeyId}, ${params.project ?? null},
				${params.gitBranch ?? null}, ${params.model ?? null}, ${params.agentType ?? null},
				${startedAt ?? new Date().toISOString()})
			ON CONFLICT (trace_id) DO UPDATE SET
				project = COALESCE(traces.project, EXCLUDED.project),
				git_branch = COALESCE(traces.git_branch, EXCLUDED.git_branch),
				model = COALESCE(traces.model, EXCLUDED.model),
				agent_type = COALESCE(traces.agent_type, EXCLUDED.agent_type),
				started_at = CASE WHEN ${startedAt}::timestamptz IS NOT NULL
					AND ${startedAt}::timestamptz < traces.started_at
					THEN ${startedAt}::timestamptz ELSE traces.started_at END
			RETURNING *
		`;
		return this.normalizeTrace(rows[0] as Record<string, unknown>);
	}

	async upsertSpan(params: UpsertSpanParams): Promise<SpanRow> {
		return this.sql.begin(async (tx: Sql) => {
			// Serialises concurrent writers of the same span without needing the
			// unique index, which older databases with duplicates cannot get.
			await tx`SELECT pg_advisory_xact_lock(hashtext(${`${params.traceId}|${params.spanId}`}))`;
			const found = await tx<Record<string, unknown>[]>`
				SELECT * FROM spans WHERE trace_id = ${params.traceId} AND span_id = ${params.spanId} LIMIT 1
			`;
			const existing =
				found.length > 0 ? this.normalizeSpan(found[0] as Record<string, unknown>) : null;
			const { params: m, status } = mergeSpan(existing, params);
			const attrs = toJsonb(m.attributes);
			const id = existing?.id ?? crypto.randomUUID();

			const rows = existing
				? await tx<Record<string, unknown>[]>`
					UPDATE spans SET parent_span_id = ${m.parentSpanId ?? null}, name = ${m.name},
						kind = ${m.kind}, status = ${status}, started_at = ${m.startedAt},
						ended_at = ${m.endedAt ?? null}, duration_ms = ${m.durationMs ?? null},
						tool_name = ${m.toolName ?? null}, input_summary = ${m.inputSummary ?? null},
						output_summary = ${m.outputSummary ?? null},
						exit_code = ${m.exitCode ?? null}, output_size = ${m.outputSize ?? null},
						model = ${m.model ?? null}, input_tokens = ${m.inputTokens ?? null},
						output_tokens = ${m.outputTokens ?? null}, cache_read_tokens = ${m.cacheReadTokens ?? null},
						cache_create_tokens = ${m.cacheCreateTokens ?? null}, cost_usd = ${m.costUsd ?? null},
						attributes = ${attrs}::text::jsonb, linked_trace_id = ${m.linkedTraceId ?? null}
					WHERE id = ${id}
					RETURNING *`
				: await tx<Record<string, unknown>[]>`
					INSERT INTO spans (id, trace_id, span_id, parent_span_id, name, kind, status, started_at,
						ended_at, duration_ms, tool_name, input_summary, output_summary, exit_code,
						output_size, model, input_tokens, output_tokens, cache_read_tokens,
						cache_create_tokens, cost_usd, attributes, linked_trace_id)
					VALUES (${id}, ${m.traceId}, ${m.spanId}, ${m.parentSpanId ?? null}, ${m.name}, ${m.kind},
						${status}, ${m.startedAt}, ${m.endedAt ?? null}, ${m.durationMs ?? null},
						${m.toolName ?? null}, ${m.inputSummary ?? null}, ${m.outputSummary ?? null},
						${m.exitCode ?? null},
						${m.outputSize ?? null}, ${m.model ?? null}, ${m.inputTokens ?? null},
						${m.outputTokens ?? null}, ${m.cacheReadTokens ?? null}, ${m.cacheCreateTokens ?? null},
						${m.costUsd ?? null}, ${attrs}::text::jsonb, ${m.linkedTraceId ?? null})
					RETURNING *`;
			return this.normalizeSpan(rows[0] as Record<string, unknown>);
		});
	}

	async setTraceTitle(traceId: string, title: string, source: TitleSource): Promise<void> {
		const rank = TITLE_RANK[source];
		await this.sql`
			UPDATE traces SET title = ${title}, title_source = ${source}
			WHERE trace_id = ${traceId} AND (title IS NULL OR CASE title_source WHEN 'custom' THEN 3 WHEN 'ai' THEN 2 WHEN 'prompt' THEN 1 ELSE 0 END < ${rank}
				OR (CASE title_source WHEN 'custom' THEN 3 WHEN 'ai' THEN 2 WHEN 'prompt' THEN 1 ELSE 0 END = ${rank} AND ${source} != 'prompt'))
		`;
	}

	async sessionStats(traceIds: string[]): Promise<SessionStats[]> {
		if (traceIds.length === 0) return [];
		const rows: SessionStatsRow[] = await this.sql`
			SELECT ${this.sql.unsafe(SESSION_STATS_COLUMNS)} FROM spans
			WHERE trace_id = ANY(${traceIds}) GROUP BY trace_id
		`;
		const traces: TraceTimes[] = await this.sql`
			SELECT trace_id, started_at, ended_at FROM traces WHERE trace_id = ANY(${traceIds})
		`;
		const byId = new Map(rows.map((r) => [r.trace_id, r]));
		const times = new Map(traces.map((t) => [t.trace_id, t]));
		return traceIds.map((id) => toSessionStats(id, byId.get(id), times.get(id)));
	}

	async sessionEvents(
		traceId: string,
	): Promise<{ events: SessionEvent[]; notificationCount: number }> {
		const rows: SessionEventRow[] = await this.sql`
			SELECT ${this.sql.unsafe(SESSION_EVENT_COLUMNS)} FROM spans
			WHERE id IN (
				SELECT id FROM (
					SELECT id, ${this.sql.unsafe(COPY_RANK)} AS copy FROM spans
					WHERE trace_id = ${traceId} AND kind != 'notification'
				) ranked WHERE copy = 1
			) ORDER BY started_at ASC, id ASC
		`;
		const notes: { n: number | string }[] = await this.sql`
			SELECT COUNT(*) AS n FROM spans WHERE trace_id = ${traceId} AND kind = 'notification'
		`;
		return { events: rows.map(toSessionEvent), notificationCount: Number(notes[0]?.n ?? 0) };
	}

	async recentEvents(traceIds: string[], limit: number): Promise<Map<string, SessionEvent[]>> {
		const rows: (SessionEventRow & { trace_id: string })[] = await this.sql`
			SELECT wanted.trace_id, newest.*
			FROM unnest(${traceIds}::text[]) AS wanted(trace_id)
			CROSS JOIN LATERAL (
				SELECT ${this.sql.unsafe(SESSION_EVENT_COLUMNS)} FROM spans
				WHERE spans.trace_id = wanted.trace_id AND kind != 'notification'
				ORDER BY started_at DESC, id DESC LIMIT ${limit}
			) newest
		`;
		const events = new Map<string, SessionEvent[]>(traceIds.map((id) => [id, []]));
		for (const row of rows) events.get(row.trace_id)?.push(toSessionEvent(row));
		return events;
	}

	async unparentedSpans(traceId: string, until: string): Promise<UnparentedSpan[]> {
		const rows: { span_id: string; kind: string; name: string; started_at: Date }[] = await this
			.sql`
			SELECT span_id, kind, name, started_at FROM spans
			WHERE trace_id = ${traceId} AND started_at <= ${until}
				AND parent_span_id IS NULL AND kind IN ('tool', 'reply')
			ORDER BY started_at
		`;
		return rows.map((r) => ({
			span_id: r.span_id,
			kind: r.kind === "reply" ? "reply" : "tool",
			name: r.name,
			started_at: r.started_at.toISOString(),
		}));
	}

	async deleteTraces(apiKeyIds: string[]): Promise<void> {
		await this.sql.begin(async (tx: Sql) => {
			await tx`
				DELETE FROM spans WHERE trace_id IN (
					SELECT trace_id FROM traces WHERE api_key_id = ANY(${apiKeyIds}::text[])
				)
			`;
			await tx`DELETE FROM traces WHERE api_key_id = ANY(${apiKeyIds}::text[])`;
			await tx`DELETE FROM telemetry_metrics WHERE api_key_id = ANY(${apiKeyIds}::text[])`;
		});
	}

	async getSpan(traceId: string, spanId: string): Promise<SpanRow | null> {
		const rows: Record<string, unknown>[] = await this.sql`
			SELECT * FROM spans WHERE trace_id = ${traceId} AND span_id = ${spanId}
		`;
		const row = rows[0];
		return row ? this.normalizeSpan(row) : null;
	}

	async getSpanTraceIds(spanId: string): Promise<string[]> {
		const rows = await this.sql<{ trace_id: string }[]>`
			SELECT DISTINCT trace_id FROM spans WHERE span_id = ${spanId}
		`;
		return rows.map((r: { trace_id: string }) => r.trace_id);
	}

	async recomputeTraceTotals(traceId: string): Promise<void> {
		// See SqliteTelemetryProvider.recomputeTraceTotals for the dedupe rule.
		await this.sql`
			WITH ranked AS (
				SELECT kind, status, model, started_at, input_tokens, output_tokens,
					cache_read_tokens, cache_create_tokens, cost_usd,
					${this.sql.unsafe(COPY_RANK)} AS rn
				FROM spans WHERE trace_id = ${traceId} AND kind IN ('turn', 'tool')
			),
			s AS (SELECT * FROM ranked WHERE rn = 1),
			agg AS (
				SELECT
					COUNT(*) FILTER (WHERE kind = 'turn') AS turns,
					COALESCE(SUM(input_tokens) FILTER (WHERE kind = 'turn'), 0) AS input_tokens,
					COALESCE(SUM(output_tokens) FILTER (WHERE kind = 'turn'), 0) AS output_tokens,
					COALESCE(SUM(cache_read_tokens) FILTER (WHERE kind = 'turn'), 0) AS cache_read_tokens,
					COALESCE(SUM(cache_create_tokens) FILTER (WHERE kind = 'turn'), 0) AS cache_create_tokens,
					COALESCE(SUM(cost_usd) FILTER (WHERE kind = 'turn'), 0) AS cost_usd,
					COUNT(*) FILTER (WHERE kind = 'tool') AS tool_calls,
					COUNT(*) FILTER (WHERE kind = 'tool' AND status = 'error') AS tool_failures,
					(SELECT model FROM s WHERE kind = 'turn' AND model IS NOT NULL
						ORDER BY started_at DESC LIMIT 1) AS last_model
				FROM s
			)
			UPDATE traces t SET
				total_turns = agg.turns,
				total_input_tokens = agg.input_tokens,
				total_output_tokens = agg.output_tokens,
				total_cache_read_tokens = agg.cache_read_tokens,
				total_cache_create_tokens = agg.cache_create_tokens,
				total_cost_usd = agg.cost_usd,
				total_tool_calls = agg.tool_calls,
				total_tool_failures = agg.tool_failures,
				model = COALESCE(agg.last_model, t.model)
			FROM agg
			WHERE t.trace_id = ${traceId}
		`;
		const cutoff = idleCutoff();
		await this.sql`
			UPDATE traces t SET
				status = CASE WHEN a.last < ${cutoff}::timestamptz THEN 'ended' ELSE 'active' END,
				ended_at = CASE WHEN a.last < ${cutoff}::timestamptz THEN a.last ELSE NULL END
			FROM (SELECT MAX(COALESCE(ended_at, started_at)) AS last FROM spans WHERE trace_id = ${traceId}) a
			WHERE t.trace_id = ${traceId} AND a.last IS NOT NULL
		`;
	}

	async endIdleTraces(cutoff: string): Promise<number> {
		const result = await this.sql`
			UPDATE traces t SET status = 'ended', ended_at = COALESCE(a.last, t.started_at)
			FROM (
				SELECT tr.trace_id, MAX(COALESCE(s.ended_at, s.started_at)) AS last
				FROM traces tr LEFT JOIN spans s ON s.trace_id = tr.trace_id
				WHERE tr.status = 'active'
				GROUP BY tr.trace_id
			) a
			WHERE t.trace_id = a.trace_id AND COALESCE(a.last, t.started_at) < ${cutoff}::timestamptz
		`;
		return result.count;
	}

	// --- Query ---

	async getTrace(traceId: string): Promise<TraceRow | null> {
		const rows = await this.sql<Record<string, unknown>[]>`
			SELECT * FROM traces WHERE trace_id = ${traceId}
		`;
		return rows.length > 0 ? this.normalizeTrace(rows[0] as Record<string, unknown>) : null;
	}

	async listTraces(opts: TraceQueryOpts): Promise<TraceRow[]> {
		const conditions: string[] = [];
		const params: unknown[] = [];
		let idx = 1;

		if (opts.from) {
			conditions.push(`started_at >= $${idx++}`);
			params.push(opts.from);
		}
		if (opts.to) {
			conditions.push(`started_at <= $${idx++}`);
			params.push(opts.to);
		}
		if (opts.apiKeyId) {
			conditions.push(`api_key_id = $${idx++}`);
			params.push(opts.apiKeyId);
		}
		if (opts.project) {
			conditions.push(`project = $${idx++}`);
			params.push(opts.project);
		}
		if (opts.status) {
			conditions.push(`status = $${idx++}`);
			params.push(opts.status);
		}
		if (opts.model) {
			conditions.push(`model = $${idx++}`);
			params.push(opts.model);
		}
		if (opts.apiKeyIds !== undefined) {
			conditions.push(pgKeyFilter("traces", idx++));
			params.push(opts.apiKeyIds);
		}
		if (opts.agent) {
			conditions.push(`agent_type = $${idx++}`);
			params.push(opts.agent);
		}
		if (opts.touchedSince) {
			const at = idx++;
			conditions.push(`(status = 'active' OR started_at >= $${at} OR ended_at >= $${at})`);
			params.push(opts.touchedSince);
		}
		if (opts.q) {
			const at = idx++;
			conditions.push(`(title ILIKE $${at} OR project ILIKE $${at})`);
			params.push(`%${escapeLike(opts.q)}%`);
		}

		const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		const limit = Math.min(opts.limit ?? 50, 200);
		const offset = opts.offset ?? 0;
		params.push(limit, offset);

		const rows = await this.sql.unsafe(
			`SELECT * FROM traces ${where} ORDER BY started_at DESC LIMIT $${idx++} OFFSET $${idx++}`,
			params,
		);
		return (rows as Record<string, unknown>[]).map((r) => this.normalizeTrace(r));
	}

	async getSpansForTrace(traceId: string, kind?: SpanKind): Promise<SpanRow[]> {
		if (kind) {
			const rows = await this.sql<Record<string, unknown>[]>`
				SELECT * FROM spans WHERE trace_id = ${traceId} AND kind = ${kind} ORDER BY started_at ASC
			`;
			return (rows as Record<string, unknown>[]).map((r: Record<string, unknown>) =>
				this.normalizeSpan(r),
			);
		}
		const rows = await this.sql<Record<string, unknown>[]>`
			SELECT * FROM spans WHERE trace_id = ${traceId} ORDER BY started_at ASC
		`;
		return (rows as Record<string, unknown>[]).map((r: Record<string, unknown>) =>
			this.normalizeSpan(r),
		);
	}

	// --- Aggregation ---

	async skillCalls(opts: { apiKeyIds?: string[]; from: string }): Promise<SkillCallRow[]> {
		const scoped = opts.apiKeyIds !== undefined;
		const rows = await this.sql.unsafe(
			`SELECT trace_id, kind, input_summary, status, started_at FROM spans
			 WHERE ((kind = 'tool' AND tool_name IN ('Skill', 'skill')) OR (kind = 'prompt' AND input_summary LIKE '%<command-name>%'))
			   AND input_summary IS NOT NULL AND started_at >= $1 ${scoped ? `AND ${pgKeyFilter("spans", 2)}` : ""}`,
			scoped ? [opts.from, opts.apiKeyIds] : [opts.from],
		);
		return rows.map((r: Record<string, unknown>) => ({
			trace_id: String(r.trace_id),
			kind: String(r.kind),
			input_summary: String(r.input_summary),
			status: String(r.status),
			started_at: r.started_at instanceof Date ? r.started_at.toISOString() : String(r.started_at),
		}));
	}

	async agentCounts(opts: Pick<DateRangeOpts, "apiKeyIds"> = {}): Promise<AgentCount[]> {
		const scoped = opts.apiKeyIds !== undefined;
		const rows = await this.sql.unsafe(
			`SELECT agent_type, COUNT(*)::int as session_count
			 FROM traces WHERE agent_type IS NOT NULL ${scoped ? `AND ${pgKeyFilter("traces", 1)}` : ""}
			 GROUP BY agent_type ORDER BY session_count DESC, agent_type`,
			scoped ? [opts.apiKeyIds] : [],
		);
		return rows.map((r: Record<string, unknown>) => ({
			agent_type: String(r.agent_type),
			session_count: Number(r.session_count),
		}));
	}

	async costByProject(opts: DateRangeOpts): Promise<ProjectCost[]> {
		const { where, params } = this.buildDateFilter(opts);
		const rows = await this.sql.unsafe(
			`SELECT
				COALESCE(project, '(unknown)') as project,
				SUM(total_cost_usd) as total_cost_usd,
				COUNT(*) as session_count,
				SUM(total_turns) as total_turns
			 FROM traces ${where}
			 GROUP BY project ORDER BY total_cost_usd DESC`,
			params,
		);
		return rows as ProjectCost[];
	}

	async costByModel(opts: DateRangeOpts): Promise<ModelCost[]> {
		const { where, params } = this.buildDateFilter(opts);
		const rows = await this.sql.unsafe(
			`SELECT
				COALESCE(model, '(unknown)') as model,
				SUM(total_cost_usd) as total_cost_usd,
				SUM(total_input_tokens) as total_input_tokens,
				SUM(total_output_tokens) as total_output_tokens,
				COUNT(*) as session_count
			 FROM traces ${where}
			 GROUP BY model ORDER BY total_cost_usd DESC`,
			params,
		);
		return rows as ModelCost[];
	}

	async costByDay(opts: DateRangeOpts): Promise<DailyCost[]> {
		const { where, params } = this.buildDateFilter(opts);
		const rows = await this.sql.unsafe(
			`SELECT
				to_char(started_at::date, 'YYYY-MM-DD') as date,
				SUM(total_cost_usd) as total_cost_usd,
				COUNT(*) as session_count,
				SUM(total_turns) as total_turns
			 FROM traces ${where}
			 GROUP BY 1 ORDER BY 1 ASC`,
			params,
		);
		return (rows as Array<Record<string, unknown>>).map((r) => ({
			date: String(r.date),
			total_cost_usd: Number(r.total_cost_usd),
			session_count: Number(r.session_count),
			total_turns: Number(r.total_turns),
		}));
	}

	async dailyBreakdown(opts: DateRangeOpts, by: BreakdownDimension): Promise<DailyBreakdownRow[]> {
		const { where, params } = this.buildDateFilter(opts);
		const column = BREAKDOWN_COLUMN[by];
		const rows = await this.sql.unsafe(
			`SELECT
				to_char(started_at::date, 'YYYY-MM-DD') as date,
				COALESCE(${column}, 'unknown') as key,
				SUM(total_cost_usd) as cost_usd,
				COUNT(*) as sessions,
				SUM(total_input_tokens) as input_tokens,
				SUM(total_output_tokens) as output_tokens,
				SUM(total_cache_read_tokens) as cache_read_tokens,
				SUM(total_cache_create_tokens) as cache_create_tokens
			 FROM traces ${where}
			 GROUP BY 1, 2 ORDER BY 1, 2`,
			params,
		);
		return rows.map((r: Record<string, unknown>) => ({
			date: String(r.date),
			key: String(r.key),
			cost_usd: Number(r.cost_usd),
			sessions: Number(r.sessions),
			input_tokens: Number(r.input_tokens),
			output_tokens: Number(r.output_tokens),
			cache_read_tokens: Number(r.cache_read_tokens),
			cache_create_tokens: Number(r.cache_create_tokens),
		}));
	}

	async toolUsageStats(opts: DateRangeOpts): Promise<ToolStats[]> {
		const { where, params } = this.buildDateFilter(opts, "spans");
		const kindCondition = where ? " AND kind = 'tool'" : "WHERE kind = 'tool'";
		const rows = await this.sql.unsafe(
			`SELECT
				tool_name,
				COUNT(*) as call_count,
				SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as failure_count,
				ROUND(CAST(SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS NUMERIC) / COUNT(*), 4) as failure_rate,
				ROUND(AVG(duration_ms)::numeric, 1) as avg_duration_ms,
				COALESCE(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_ms), 0) as p95_duration_ms
			 FROM spans ${where}${kindCondition}
			 AND tool_name IS NOT NULL
			 GROUP BY tool_name ORDER BY call_count DESC`,
			params,
		);
		return rows as ToolStats[];
	}

	async modelDetails(opts: DateRangeOpts): Promise<import("./telemetry.js").ModelDetail[]> {
		const { where, params } = this.buildDateFilter(opts);
		const rows = await this.sql.unsafe(
			`SELECT
				COALESCE(model, '(unknown)') as model,
				COUNT(*)::int as session_count,
				SUM(total_turns)::int as total_turns,
				SUM(total_input_tokens)::bigint as total_input_tokens,
				SUM(total_output_tokens)::bigint as total_output_tokens,
				SUM(total_cache_read_tokens)::bigint as total_cache_read_tokens,
				SUM(total_cache_create_tokens)::bigint as total_cache_create_tokens,
				SUM(total_cost_usd) as total_cost_usd,
				ROUND(SUM(total_output_tokens)::numeric / NULLIF(SUM(total_turns), 0)) as avg_output_per_turn,
				ROUND(SUM(total_input_tokens)::numeric / NULLIF(SUM(total_turns), 0)) as avg_input_per_turn,
				ROUND(SUM(total_cost_usd)::numeric / NULLIF(SUM(total_turns), 0), 4) as avg_cost_per_turn,
				ROUND(SUM(total_cache_read_tokens)::numeric / NULLIF(SUM(total_cache_read_tokens) + SUM(total_cache_create_tokens) + SUM(total_input_tokens), 0), 4) as cache_hit_rate
			 FROM traces
			 ${where}
			 GROUP BY model
			 HAVING SUM(total_turns) > 0
			 ORDER BY SUM(total_cost_usd) DESC`,
			params,
		);
		return rows.map((r: Record<string, unknown>) => ({
			model: String(r.model),
			session_count: Number(r.session_count),
			total_turns: Number(r.total_turns),
			total_input_tokens: Number(r.total_input_tokens),
			total_output_tokens: Number(r.total_output_tokens),
			total_cache_read_tokens: Number(r.total_cache_read_tokens),
			total_cache_create_tokens: Number(r.total_cache_create_tokens),
			total_cost_usd: Number(r.total_cost_usd),
			avg_output_per_turn: Number(r.avg_output_per_turn),
			avg_input_per_turn: Number(r.avg_input_per_turn),
			avg_cost_per_turn: Number(r.avg_cost_per_turn),
			cache_hit_rate: Number(r.cache_hit_rate ?? 0),
		}));
	}

	async healthy(): Promise<boolean> {
		try {
			await this.sql`SELECT 1`;
			return true;
		} catch {
			return false;
		}
	}

	// --- Helpers ---

	private buildDateFilter(
		opts: DateRangeOpts,
		table: "traces" | "spans" = "traces",
	): { where: string; params: unknown[] } {
		const conditions: string[] = [];
		const params: unknown[] = [];
		let idx = 1;
		if (opts.apiKeyIds !== undefined) {
			conditions.push(pgKeyFilter(table, idx));
			params.push(opts.apiKeyIds);
			idx++;
		}

		if (opts.from) {
			conditions.push(`started_at >= $${idx++}`);
			params.push(opts.from);
		}
		if (opts.to) {
			conditions.push(`started_at <= $${idx++}`);
			params.push(opts.to);
		}
		if (opts.apiKeyId) {
			conditions.push(`api_key_id = $${idx++}`);
			params.push(opts.apiKeyId);
		}
		if (opts.project) {
			conditions.push(`project = $${idx++}`);
			params.push(opts.project);
		}

		return {
			where: conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "",
			params,
		};
	}

	// Postgres returns Date objects and bigints; normalize to match TraceRow/SpanRow interfaces
	private normalizeTrace(row: Record<string, unknown>): TraceRow {
		return {
			id: String(row.id),
			trace_id: String(row.trace_id),
			api_key_id: String(row.api_key_id),
			project: row.project ? String(row.project) : null,
			git_branch: row.git_branch ? String(row.git_branch) : null,
			model: row.model ? String(row.model) : null,
			agent_type: row.agent_type ? String(row.agent_type) : null,
			status: String(row.status),
			started_at:
				row.started_at instanceof Date ? row.started_at.toISOString() : String(row.started_at),
			ended_at:
				row.ended_at instanceof Date
					? row.ended_at.toISOString()
					: row.ended_at
						? String(row.ended_at)
						: null,
			total_input_tokens: Number(row.total_input_tokens ?? 0),
			total_output_tokens: Number(row.total_output_tokens ?? 0),
			total_cache_read_tokens: Number(row.total_cache_read_tokens ?? 0),
			total_cache_create_tokens: Number(row.total_cache_create_tokens ?? 0),
			total_cost_usd: Number(row.total_cost_usd ?? 0),
			total_turns: Number(row.total_turns ?? 0),
			total_tool_calls: Number(row.total_tool_calls ?? 0),
			total_tool_failures: Number(row.total_tool_failures ?? 0),
			summary: row.summary ? String(row.summary) : null,
			title: row.title ? String(row.title) : null,
			title_source: titleSource(row.title_source),
			last_compressed_at:
				row.last_compressed_at instanceof Date
					? row.last_compressed_at.toISOString()
					: row.last_compressed_at
						? String(row.last_compressed_at)
						: null,
		};
	}

	private normalizeSpan(row: Record<string, unknown>): SpanRow {
		return {
			id: String(row.id),
			trace_id: String(row.trace_id),
			span_id: String(row.span_id),
			parent_span_id: row.parent_span_id ? String(row.parent_span_id) : null,
			name: String(row.name),
			kind: String(row.kind),
			status: String(row.status),
			started_at:
				row.started_at instanceof Date ? row.started_at.toISOString() : String(row.started_at),
			ended_at:
				row.ended_at instanceof Date
					? row.ended_at.toISOString()
					: row.ended_at
						? String(row.ended_at)
						: null,
			duration_ms: row.duration_ms != null ? Number(row.duration_ms) : null,
			tool_name: row.tool_name ? String(row.tool_name) : null,
			input_summary: row.input_summary ? String(row.input_summary) : null,
			exit_code: row.exit_code != null ? Number(row.exit_code) : null,
			output_size: row.output_size != null ? Number(row.output_size) : null,
			output_summary: row.output_summary != null ? String(row.output_summary) : null,
			model: row.model ? String(row.model) : null,
			input_tokens: row.input_tokens != null ? Number(row.input_tokens) : null,
			output_tokens: row.output_tokens != null ? Number(row.output_tokens) : null,
			cache_read_tokens: row.cache_read_tokens != null ? Number(row.cache_read_tokens) : null,
			cache_create_tokens: row.cache_create_tokens != null ? Number(row.cache_create_tokens) : null,
			cost_usd: row.cost_usd != null ? Number(row.cost_usd) : null,
			attributes: row.attributes
				? typeof row.attributes === "string"
					? row.attributes
					: JSON.stringify(row.attributes)
				: null,
			linked_trace_id: row.linked_trace_id ? String(row.linked_trace_id) : null,
		};
	}
}
