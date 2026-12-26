import type {
	AgentCount,
	BreakdownDimension,
	DailyBreakdownRow,
	SessionEvent,
	SessionStats,
	SpanKind,
	SpanRow,
	TitleSource,
	TraceRow,
} from "@husk/contracts";
import { getLogger } from "@logtape/logtape";
import type { UpsertSpanParams } from "./span-merge.js";

const log = getLogger(["husk", "telemetry"]);

// --- Types ---

export interface StartTraceParams {
	traceId: string;
	apiKeyId: string;
	project?: string | null;
	gitBranch?: string | null;
	model?: string | null;
	agentType?: string | null;
	startedAt?: string;
}

export interface TraceTotals {
	totalInputTokens?: number;
	totalOutputTokens?: number;
	totalCacheReadTokens?: number;
	totalCacheCreateTokens?: number;
	totalCostUsd?: number;
	totalTurns?: number;
	totalToolCalls?: number;
	totalToolFailures?: number;
}

export interface CreateSpanParams {
	traceId: string;
	spanId: string;
	/** Defaults to "ok". Set here rather than patched afterwards, so a retried insert can't lose it. */
	status?: "ok" | "error";
	parentSpanId?: string | null;
	name: string;
	kind: SpanKind;
	startedAt: string;
	endedAt?: string | null;
	durationMs?: number | null;
	toolName?: string | null;
	inputSummary?: string | null;
	outputSummary?: string | null;
	exitCode?: number | null;
	outputSize?: number | null;
	model?: string | null;
	inputTokens?: number | null;
	outputTokens?: number | null;
	cacheReadTokens?: number | null;
	cacheCreateTokens?: number | null;
	costUsd?: number | null;
	attributes?: Record<string, unknown> | null;
	linkedTraceId?: string | null;
}

export interface SpanUpdates {
	endedAt?: string;
	durationMs?: number;
	status?: string;
	exitCode?: number;
	outputSize?: number;
	inputTokens?: number;
	outputTokens?: number;
	cacheReadTokens?: number;
	cacheCreateTokens?: number;
	costUsd?: number;
	attributes?: Record<string, unknown>;
}

export interface DateRangeOpts {
	from?: string;
	to?: string;
	apiKeyId?: string;
	/** Only data sent with these keys; undefined means everyone's, empty means none. */
	apiKeyIds?: string[];
	project?: string;
}

export type {
	AgentCount,
	BreakdownDimension,
	DailyBreakdownRow,
	SessionEvent,
	SessionStats,
	SpanKind,
	SpanRow,
	TitleSource,
	TraceRow,
} from "@husk/contracts";

/** A session with no span starting or ending for this long counts as ended. */
export const TRACE_IDLE_MS = 30 * 60 * 1000;

export function idleCutoff(now = Date.now()): string {
	return new Date(now - TRACE_IDLE_MS).toISOString();
}

export interface TraceQueryOpts extends DateRangeOpts {
	status?: string;
	model?: string;
	agent?: string;
	/** Case-insensitive match on title or project. */
	q?: string;
	/** Open sessions, plus any that started or ended at or after this time. */
	touchedSince?: string;
	limit?: number;
	offset?: number;
}

export interface ProjectCost {
	project: string;
	total_cost_usd: number;
	session_count: number;
	total_turns: number;
	last_active: string | null;
}

export interface ModelCost {
	model: string;
	total_cost_usd: number;
	total_input_tokens: number;
	total_output_tokens: number;
	session_count: number;
}

export interface DailyCost {
	date: string;
	total_cost_usd: number;
	session_count: number;
	total_turns: number;
}

export interface ToolStats {
	tool_name: string;
	call_count: number;
	failure_count: number;
	failure_rate: number;
	avg_duration_ms: number;
	p95_duration_ms: number;
}

export interface ModelDetail {
	model: string;
	session_count: number;
	total_turns: number;
	total_input_tokens: number;
	total_output_tokens: number;
	total_cache_read_tokens: number;
	total_cache_create_tokens: number;
	total_cost_usd: number;
	avg_output_per_turn: number;
	avg_input_per_turn: number;
	avg_cost_per_turn: number;
	cache_hit_rate: number;
}

// --- Interface ---

export interface SkillCallRow {
	trace_id: string;
	kind: string;
	input_summary: string;
	status: string;
	started_at: string;
}

export interface UnparentedSpan {
	span_id: string;
	kind: "tool" | "reply";
	name: string;
	started_at: string;
}

export interface TelemetryProvider {
	readonly name: string;
	init(): Promise<void>;

	// Ingest
	startTrace(params: StartTraceParams): Promise<TraceRow>;
	endTrace(traceId: string, totals: TraceTotals): Promise<void>;
	createSpan(params: CreateSpanParams): Promise<SpanRow>;
	/** Update one span. span_id is only unique within a trace, so both are required. */
	updateSpan(traceId: string, spanId: string, updates: SpanUpdates): Promise<void>;

	// Merge-safe ingest: several sources (OTel, session logs) describe the same
	// session, so writes must be idempotent and order-independent.
	/** Create the trace if missing; otherwise fill null fields and move started_at earlier. */
	ensureTrace(params: StartTraceParams): Promise<TraceRow>;
	/** Insert or merge a span keyed by (trace_id, span_id). */
	upsertSpan(params: UpsertSpanParams): Promise<SpanRow>;
	/** Derive trace totals from its spans instead of incrementing them. */
	recomputeTraceTotals(traceId: string): Promise<void>;
	/** Traces containing a span with this span_id (span IDs are only unique per trace). */
	getSpanTraceIds(spanId: string): Promise<string[]>;
	/** Set the title unless a higher-ranked one is already there (custom > ai > prompt). */
	setTraceTitle(traceId: string, title: string, source: TitleSource): Promise<void>;
	deleteTraces(apiKeyIds: string[]): Promise<void>;
	/** End active traces whose last activity is before `cutoff`. Returns how many. */
	endIdleTraces(cutoff: string): Promise<number>;

	// Query
	getTrace(traceId: string): Promise<TraceRow | null>;
	listTraces(opts: TraceQueryOpts): Promise<TraceRow[]>;
	sessionStats(traceIds: string[]): Promise<SessionStats[]>;
	/** Spans for the session view, oldest first, without startup notifications. */
	sessionEvents(traceId: string): Promise<{ events: SessionEvent[]; notificationCount: number }>;
	getSpan(traceId: string, spanId: string): Promise<SpanRow | null>;
	/** Per trace, its newest `limit` spans, newest first, startup notifications left out. */
	recentEvents(traceIds: string[], limit: number): Promise<Map<string, SessionEvent[]>>;
	unparentedSpans(traceId: string, until: string): Promise<UnparentedSpan[]>;
	getSpansForTrace(traceId: string, kind?: SpanKind): Promise<SpanRow[]>;

	// Aggregation
	/** Skill tool calls, and the prompts that are typed slash commands. */
	skillCalls(opts: Pick<DateRangeOpts, "apiKeyIds"> & { from: string }): Promise<SkillCallRow[]>;
	agentCounts(opts?: Pick<DateRangeOpts, "apiKeyIds">): Promise<AgentCount[]>;
	costByProject(opts: DateRangeOpts): Promise<ProjectCost[]>;
	costByModel(opts: DateRangeOpts): Promise<ModelCost[]>;
	costByDay(opts: DateRangeOpts): Promise<DailyCost[]>;
	dailyBreakdown(opts: DateRangeOpts, by: BreakdownDimension): Promise<DailyBreakdownRow[]>;
	toolUsageStats(opts: DateRangeOpts): Promise<ToolStats[]>;
	modelDetails(opts: DateRangeOpts): Promise<ModelDetail[]>;

	healthy(): Promise<boolean>;
}

// --- Singleton + factory ---

let provider: TelemetryProvider | null = null;

export function getTelemetryProvider(): TelemetryProvider {
	if (!provider) {
		throw new Error("Telemetry not initialized — call initTelemetry() first");
	}
	return provider;
}

export function getTelemetryProviderOrNull(): TelemetryProvider | null {
	return provider;
}

export function setTelemetryProvider(p: TelemetryProvider | null): void {
	provider = p;
}

export async function initTelemetry(): Promise<void> {
	const backend = process.env.HUSK_TELEMETRY ?? "sqlite";

	if (backend === "none") {
		log.info("Telemetry disabled");
		return;
	}

	switch (backend) {
		case "postgres": {
			const { PostgresTelemetryProvider } = await import("./telemetry-postgres.js");
			provider = new PostgresTelemetryProvider();
			break;
		}
		case "otlp": {
			const { OtlpTelemetryProvider } = await import("./telemetry-otlp.js");
			provider = new OtlpTelemetryProvider();
			break;
		}
		default: {
			const { SqliteTelemetryProvider } = await import("./telemetry-sqlite.js");
			provider = new SqliteTelemetryProvider();
			break;
		}
	}

	await provider.init();
	log.info("Telemetry ready ({name})", { name: provider.name });
}
