import { z } from "zod";

export const traceRowSchema = z.object({
	id: z.string(),
	trace_id: z.string(),
	api_key_id: z.string(),
	project: z.string().nullable(),
	git_branch: z.string().nullable(),
	model: z.string().nullable(),
	agent_type: z.string().nullable(),
	status: z.string(),
	started_at: z.string(),
	ended_at: z.string().nullable(),
	total_input_tokens: z.number(),
	total_output_tokens: z.number(),
	total_cache_read_tokens: z.number(),
	total_cache_create_tokens: z.number(),
	total_cost_usd: z.number(),
	total_turns: z.number(),
	total_tool_calls: z.number(),
	total_tool_failures: z.number(),
	summary: z.string().nullable(),
	last_compressed_at: z.string().nullable(),
	/** Session title: a custom name, the agent's own title, or the first prompt. */
	title: z.string().nullable(),
	title_source: z.enum(["custom", "ai", "prompt"]).nullable(),
});
export type TraceRow = z.infer<typeof traceRowSchema>;

/** Per-session counts the session list shows next to the trace totals. */
export const sessionStatsSchema = z.object({
	trace_id: z.string(),
	error_count: z.number(),
	subagent_count: z.number(),
	compaction_count: z.number(),
	/** Largest input + cache read + cache write of any one turn. */
	context_peak_tokens: z.number(),
	last_activity_at: z.string(),
});
export type SessionStats = z.infer<typeof sessionStatsSchema>;

/** GET /telemetry/sessions */
export const sessionRowSchema = traceRowSchema.extend(sessionStatsSchema.shape);
export type SessionRow = z.infer<typeof sessionRowSchema>;

/**
 * One span as the session view needs it: prompt, reply, subagent and
 * compaction text in full, tool input cut to a preview. Tool output and the
 * full input come from GET /telemetry/sessions/:traceId/spans/:spanId.
 */
export const sessionEventSchema = z.object({
	span_id: z.string(),
	parent_span_id: z.string().nullable(),
	kind: z.string(),
	name: z.string(),
	tool_name: z.string().nullable(),
	status: z.string(),
	started_at: z.string(),
	ended_at: z.string().nullable(),
	duration_ms: z.number().nullable(),
	model: z.string().nullable(),
	input_tokens: z.number().nullable(),
	output_tokens: z.number().nullable(),
	cache_read_tokens: z.number().nullable(),
	cache_create_tokens: z.number().nullable(),
	cost_usd: z.number().nullable(),
	exit_code: z.number().nullable(),
	linked_trace_id: z.string().nullable(),
	text: z.string().nullable(),
	input_preview: z.string().nullable(),
	has_output: z.boolean(),
});
export type SessionEvent = z.infer<typeof sessionEventSchema>;

/** The session whose command started this one. */
export const sessionOriginSchema = z.object({
	trace_id: z.string(),
	span_id: z.string(),
	title: z.string().nullable(),
});
export type SessionOrigin = z.infer<typeof sessionOriginSchema>;

/** A Codex session started by a command in this one; `span_id` is that command. */
export const delegatedRunSchema = traceRowSchema
	.pick({
		trace_id: true,
		title: true,
		model: true,
		started_at: true,
		total_turns: true,
		total_tool_calls: true,
	})
	.extend({ span_id: z.string() });
export type DelegatedRun = z.infer<typeof delegatedRunSchema>;

/** GET /telemetry/sessions/:traceId/events (startup notifications are counted, not listed). */
export const sessionDetailSchema = z.object({
	session: sessionRowSchema,
	events: z.array(sessionEventSchema),
	notification_count: z.number(),
	started_by: sessionOriginSchema.nullable(),
	codex_runs: z.array(delegatedRunSchema),
});
export type SessionDetail = z.infer<typeof sessionDetailSchema>;

export const liveStateSchema = z.enum(["needs_you", "working", "idle", "done"]);
export type LiveState = z.infer<typeof liveStateSchema>;

/** GET /telemetry/live: sessions touched in the last 24 hours with their derived state. */
export const liveSessionSchema = sessionRowSchema.extend({
	state: liveStateSchema,
	/** Newest span other than a turn: what the agent last did or said. */
	latest_event: sessionEventSchema.nullable(),
	/** Input + cache tokens of the newest turn. */
	context_tokens: z.number(),
});
export type LiveSession = z.infer<typeof liveSessionSchema>;

export const spanRowSchema = z.object({
	id: z.string(),
	trace_id: z.string(),
	span_id: z.string(),
	parent_span_id: z.string().nullable(),
	name: z.string(),
	kind: z.string(),
	status: z.string(),
	started_at: z.string(),
	ended_at: z.string().nullable(),
	duration_ms: z.number().nullable(),
	tool_name: z.string().nullable(),
	input_summary: z.string().nullable(),
	exit_code: z.number().nullable(),
	output_size: z.number().nullable(),
	model: z.string().nullable(),
	input_tokens: z.number().nullable(),
	output_tokens: z.number().nullable(),
	cache_read_tokens: z.number().nullable(),
	cache_create_tokens: z.number().nullable(),
	cost_usd: z.number().nullable(),
	attributes: z.string().nullable(),
	linked_trace_id: z.string().nullable(),
	/** Reply text for `reply` spans, output for `tool` spans (truncated). */
	output_summary: z.string().nullable(),
});
export type SpanRow = z.infer<typeof spanRowSchema>;

export type TitleSource = NonNullable<TraceRow["title_source"]>;

export const traceDetailSchema = z.object({ trace: traceRowSchema, spans: z.array(spanRowSchema) });
export type TraceDetail = z.infer<typeof traceDetailSchema>;

/** GET /telemetry/agents */
export const agentCountSchema = z.object({ agent_type: z.string(), session_count: z.number() });
export type AgentCount = z.infer<typeof agentCountSchema>;

/** GET /telemetry/rate-limits: the newest sample per agent and window. */
export const rateLimitSchema = z.object({
	agent: z.string(),
	window: z.string(),
	used_percent: z.number(),
	resets_at: z.string().nullable(),
	used_usd: z.number().nullable(),
	limit_usd: z.number().nullable(),
	observed_at: z.string(),
});
export type RateLimit = z.infer<typeof rateLimitSchema>;

/** GET /telemetry/sources */
export const sourceSummarySchema = z.object({
	/** Only when listing every user's sources. */
	username: z.string().optional(),
	host: z.string(),
	source: z.string(),
	/** Streamed line by line, or uploaded as whole files. */
	kind: z.enum(["lines", "files"]),
	/** Sessions/streams for line sources, distinct paths for file sources. */
	items: z.number(),
	lines: z.number().nullable(),
	bytes: z.number(),
	last_seen: z.string(),
});
export type SourceSummary = z.infer<typeof sourceSummarySchema>;

/** GET /telemetry/stats/daily-breakdown: one row per day and agent or model (days without data are absent). */
export const dailyBreakdownRowSchema = z.object({
	date: z.string(),
	key: z.string(),
	cost_usd: z.number(),
	sessions: z.number(),
	input_tokens: z.number(),
	output_tokens: z.number(),
	cache_read_tokens: z.number(),
	cache_create_tokens: z.number(),
});
export type DailyBreakdownRow = z.infer<typeof dailyBreakdownRowSchema>;
export const breakdownDimensionSchema = z.enum(["agent", "model", "project"]);
export type BreakdownDimension = z.infer<typeof breakdownDimensionSchema>;

/** One skill as the collector describes it. The skill's text is never sent. */
export const installedSkillSchema = z.object({
	name: z.string().min(1).max(200),
	/** The plugin that ships it, or null for the user's own. */
	plugin: z.string().max(200).nullable(),
	description: z.string().max(20_000),
	lines: z.number().int().nonnegative(),
	broken_links: z.array(z.string().max(500)).max(100),
});
export type InstalledSkill = z.infer<typeof installedSkillSchema>;

/** POST /telemetry/ingest/skills */
export const skillInventorySchema = z.object({
	host: z.string().min(1).max(200),
	skills: z.array(installedSkillSchema).max(2000),
});

export const skillFindingSchema = z.object({
	rule: z.enum([
		"no-description",
		"long-description",
		"no-trigger",
		"too-long",
		"broken-link",
		"overlap",
		"unused",
	]),
	message: z.string(),
});
export type SkillFinding = z.infer<typeof skillFindingSchema>;

/** GET /telemetry/skills */
export const skillReportSchema = z.object({
	name: z.string(),
	/** Null when no collector found the skill on disk: built in, removed, or in a repository. */
	installed: installedSkillSchema.extend({ hosts: z.array(z.string()) }).nullable(),
	called_by_agent: z.number(),
	typed_by_user: z.number(),
	failed: z.number(),
	sessions: z.number(),
	last_used_at: z.string().nullable(),
	findings: z.array(skillFindingSchema),
});
export type SkillReport = z.infer<typeof skillReportSchema>;

export const spanKindSchema = z.enum([
	"turn",
	"tool",
	"subagent",
	"compaction",
	"permission",
	"notification",
	"config",
	"worktree",
	"task",
	"batch",
	"skill",
	"prompt",
	"reply",
]);
export type SpanKind = z.infer<typeof spanKindSchema>;

const timestampSchema = z
	.string()
	.datetime({ offset: true })
	.transform((value) => new Date(value).toISOString());

/** POST /telemetry/ingest/traces */
export const ingestTraceSchema = z.object({
	trace_id: z.string().min(1),
	project: z.string().nullish(),
	git_branch: z.string().nullish(),
	model: z.string().nullish(),
	agent_type: z.string().nullish(),
	started_at: timestampSchema.nullish(),
	/** "end" ends an existing trace. */
	action: z.enum(["start", "end"]).nullish(),
	totals: z
		.object({
			total_input_tokens: z.number().nullish(),
			total_output_tokens: z.number().nullish(),
			total_cache_read_tokens: z.number().nullish(),
			total_cache_create_tokens: z.number().nullish(),
			total_cost_usd: z.number().nullish(),
			total_turns: z.number().nullish(),
			total_tool_calls: z.number().nullish(),
			total_tool_failures: z.number().nullish(),
		})
		.nullish(),
});

const spanMeasurements = {
	ended_at: timestampSchema.nullish(),
	duration_ms: z.number().nullish(),
	status: z.string().nullish(),
	exit_code: z.number().nullish(),
	output_size: z.number().nullish(),
	input_tokens: z.number().nullish(),
	output_tokens: z.number().nullish(),
	cache_read_tokens: z.number().nullish(),
	cache_create_tokens: z.number().nullish(),
	cost_usd: z.number().nullish(),
	attributes: z.record(z.string(), z.unknown()).nullish(),
};

/** One span of POST /telemetry/ingest/spans */
export const ingestSpanSchema = z.object({
	trace_id: z.string().min(1),
	span_id: z.string().min(1),
	parent_span_id: z.string().nullish(),
	name: z.string().min(1),
	kind: spanKindSchema,
	started_at: timestampSchema,
	tool_name: z.string().nullish(),
	input_summary: z.string().nullish(),
	model: z.string().nullish(),
	...spanMeasurements,
});

/** POST /telemetry/ingest/spans: each span is checked against ingestSpanSchema on its own. */
export const ingestSpansSchema = z.object({ spans: z.array(z.unknown()).min(1) });

/** POST /telemetry/ingest/spans/:spanId/end */
export const ingestSpanEndSchema = z.object(spanMeasurements);
