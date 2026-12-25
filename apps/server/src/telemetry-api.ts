import {
	type LiveSession,
	type LiveState,
	type SessionDetail,
	type SessionRow,
	breakdownDimensionSchema,
	skillInventorySchema,
} from "@husk/contracts";
import { getLogger } from "@logtape/logtape";
import { type Context, Hono } from "hono";
import { keyWithScope, requireRole, sessionOrAppKey } from "./auth.js";
import { delegatedRuns, sessionOrigin } from "./codex-runs.js";
import { isUniqueViolation } from "./db-errors.js";
import { userKeyIds } from "./db.js";
import type { AppEnv } from "./env.js";
import { handleBlobCheck, handleBlobUpload } from "./ingest-blobs.js";
import { handleEventsIngest } from "./ingest-events.js";
import { deriveLiveState } from "./live-state.js";
import { latestRateLimits, rateLimitHistory } from "./rate-limits.js";
import { getCachedFindings, scanLogFiles, scanRecentTraces, scanTrace } from "./secret-scanner.js";
import { recentSessionContext } from "./session-context.js";
import { saveSkillInventory, skillReports } from "./skills.js";
import { listSources } from "./sources-summary.js";
import { traceIdForSession } from "./span-ids.js";
import { type TelemetryProvider, getTelemetryProviderOrNull } from "./telemetry.js";
import { compressTraceIfReady } from "./trace-compression-listener.js";
import { type TraceAccess, canWriteTrace, traceAccess } from "./trace-ownership.js";

const log = getLogger(["husk", "telemetry-api"]);

export const telemetryApi = new Hono<AppEnv>();

// --- Ingest endpoints (Bearer key auth) ---

const ingestApi = new Hono<AppEnv>();
ingestApi.use("*", keyWithScope("ingest"));

ingestApi.post("/traces", async (c) => {
	const provider = getTelemetryProviderOrNull();
	if (!provider) return c.json({ error: "Telemetry not configured" }, 503);

	const body = await c.req.json<{
		trace_id: string;
		project?: string;
		git_branch?: string;
		model?: string;
		agent_type?: string;
		started_at?: string;
		// If action is "end", this ends an existing trace
		action?: "start" | "end";
		totals?: {
			total_input_tokens?: number;
			total_output_tokens?: number;
			total_cache_read_tokens?: number;
			total_cache_create_tokens?: number;
			total_cost_usd?: number;
			total_turns?: number;
			total_tool_calls?: number;
			total_tool_failures?: number;
		};
	}>();

	if (!body.trace_id) {
		return c.json({ error: "trace_id is required" }, 400);
	}

	const apiKeyId = c.get("apiKey").id;
	const access = await traceAccess(provider, body.trace_id, apiKeyId);
	if (access === "forbidden") return c.json({ error: "Trace belongs to another user" }, 403);

	if (body.action === "end") {
		if (access === "missing") return c.json({ error: "Trace not found" }, 404);
		await provider.endTrace(body.trace_id, {
			totalInputTokens: body.totals?.total_input_tokens,
			totalOutputTokens: body.totals?.total_output_tokens,
			totalCacheReadTokens: body.totals?.total_cache_read_tokens,
			totalCacheCreateTokens: body.totals?.total_cache_create_tokens,
			totalCostUsd: body.totals?.total_cost_usd,
			totalTurns: body.totals?.total_turns,
			totalToolCalls: body.totals?.total_tool_calls,
			totalToolFailures: body.totals?.total_tool_failures,
		});
		// Fire-and-forget trace compression
		compressTraceIfReady(body.trace_id).catch(() => {});
		return c.json({ ok: true });
	}

	// Spans may have created the trace already (they can arrive first); this
	// fills in what they couldn't know, such as project and branch.
	const trace = await provider.ensureTrace({
		traceId: body.trace_id,
		apiKeyId,
		project: body.project,
		gitBranch: body.git_branch,
		model: body.model,
		agentType: body.agent_type,
		startedAt: body.started_at,
	});

	return c.json({ trace_id: trace.trace_id, id: trace.id }, access === "missing" ? 201 : 200);
});

ingestApi.post("/spans", async (c) => {
	const provider = getTelemetryProviderOrNull();
	if (!provider) return c.json({ error: "Telemetry not configured" }, 503);

	const body = await c.req.json<{
		spans: Array<{
			trace_id: string;
			span_id: string;
			parent_span_id?: string;
			name: string;
			kind: string;
			started_at: string;
			ended_at?: string;
			duration_ms?: number;
			status?: string;
			tool_name?: string;
			input_summary?: string;
			exit_code?: number;
			output_size?: number;
			model?: string;
			input_tokens?: number;
			output_tokens?: number;
			cache_read_tokens?: number;
			cache_create_tokens?: number;
			cost_usd?: number;
			attributes?: Record<string, unknown>;
		}>;
	}>();

	if (!body.spans?.length) {
		return c.json({ error: "spans array is required" }, 400);
	}

	const apiKeyId = c.get("apiKey").id;
	const access = new Map<string, TraceAccess>();
	let rejected = 0;
	let existing = 0;
	const created: string[] = [];
	for (const s of body.spans) {
		if (!s.trace_id || !s.span_id || !s.name || !s.kind || !s.started_at) {
			log.warn("Skipping span with missing required fields: {name}", {
				name: s.name ?? "(no name)",
			});
			continue;
		}

		let traceOk = access.get(s.trace_id);
		if (!traceOk) {
			traceOk = await traceAccess(provider, s.trace_id, apiKeyId);
			if (traceOk === "missing") {
				// The trace request may have failed or timed out while its spans got
				// through. Create the trace (first writer owns it) rather than drop
				// spans the client will now consider sent.
				const created = await provider.ensureTrace({
					traceId: s.trace_id,
					apiKeyId,
					startedAt: s.started_at,
				});
				traceOk = canWriteTrace(created, apiKeyId) ? "allowed" : "forbidden";
			}
			access.set(s.trace_id, traceOk);
		}
		if (traceOk !== "allowed") {
			rejected++;
			continue;
		}

		let span: Awaited<ReturnType<typeof provider.createSpan>>;
		try {
			span = await provider.createSpan({
				traceId: s.trace_id,
				status: s.status === "error" ? "error" : "ok",
				spanId: s.span_id,
				parentSpanId: s.parent_span_id,
				name: s.name,
				kind: s.kind as Parameters<typeof provider.createSpan>[0]["kind"],
				startedAt: s.started_at,
				endedAt: s.ended_at,
				durationMs: s.duration_ms,
				toolName: s.tool_name,
				inputSummary: s.input_summary,
				exitCode: s.exit_code,
				outputSize: s.output_size,
				model: s.model,
				inputTokens: s.input_tokens,
				outputTokens: s.output_tokens,
				cacheReadTokens: s.cache_read_tokens,
				cacheCreateTokens: s.cache_create_tokens,
				costUsd: s.cost_usd,
				attributes: s.attributes,
			});
		} catch (err) {
			// A resend after a timeout or a 503: the span is already stored.
			if (isUniqueViolation(err)) {
				existing++;
				continue;
			}
			throw err;
		}

		created.push(span.id);
	}

	return c.json(
		{
			created: created.length,
			...(existing > 0 ? { existing } : {}),
			...(rejected > 0 ? { rejected } : {}),
		},
		201,
	);
});

ingestApi.post("/spans/:spanId/end", async (c) => {
	const provider = getTelemetryProviderOrNull();
	if (!provider) return c.json({ error: "Telemetry not configured" }, 503);

	const spanId = c.req.param("spanId");
	const apiKeyId = c.get("apiKey").id;
	// span_id is only unique per trace; touch only the caller's own copies.
	const ownTraceIds: string[] = [];
	for (const traceId of await provider.getSpanTraceIds(spanId)) {
		if ((await traceAccess(provider, traceId, apiKeyId)) === "allowed") ownTraceIds.push(traceId);
	}
	if (ownTraceIds.length === 0) return c.json({ error: "Span not found" }, 404);
	const body = await c.req.json<{
		ended_at?: string;
		duration_ms?: number;
		status?: string;
		exit_code?: number;
		output_size?: number;
		input_tokens?: number;
		output_tokens?: number;
		cache_read_tokens?: number;
		cache_create_tokens?: number;
		cost_usd?: number;
		attributes?: Record<string, unknown>;
	}>();

	const updates = {
		endedAt: body.ended_at ?? new Date().toISOString(),
		durationMs: body.duration_ms,
		status: body.status,
		exitCode: body.exit_code,
		outputSize: body.output_size,
		inputTokens: body.input_tokens,
		outputTokens: body.output_tokens,
		cacheReadTokens: body.cache_read_tokens,
		cacheCreateTokens: body.cache_create_tokens,
		costUsd: body.cost_usd,
		attributes: body.attributes,
	};
	for (const traceId of ownTraceIds) await provider.updateSpan(traceId, spanId, updates);

	return c.json({ ok: true });
});

ingestApi.post("/skills", async (c) => {
	const body = skillInventorySchema.safeParse(await c.req.json().catch(() => null));
	if (!body.success) return c.json({ error: "Invalid skill inventory" }, 400);
	saveSkillInventory(c.get("apiKey").user_id, body.data.host, body.data.skills);
	return c.json({ stored: body.data.skills.length });
});

telemetryApi.get("/session-context", keyWithScope("memory"), async (c) => {
	const provider = getTelemetryProviderOrNull();
	if (!provider) return c.json({ error: "Telemetry not configured" }, 503);
	const project = c.req.query("project");
	if (!project) return c.json({ error: "project is required" }, 400);
	const sessionId = c.req.query("session_id");
	const context = await recentSessionContext(provider, {
		project,
		apiKeyIds: userKeyIds(c.get("apiKey").user_id),
		excludeTraceId: sessionId ? traceIdForSession(sessionId) : undefined,
	});
	return c.json({ context });
});

// --- Query endpoints (JWT auth, used by frontend) ---

const queryApi = new Hono<AppEnv>();
queryApi.use("*", sessionOrAppKey);

/**
 * Keys whose data the caller may see: their own, revoked ones included.
 * Admins see everyone's with ?all=1, and may open any trace by id.
 */
function visibleKeyIds(c: Context<AppEnv>): string[] | undefined {
	if (c.get("role") !== "admin") return userKeyIds(c.get("userId"));
	if (c.req.query("all") === "1" || c.req.path.startsWith("/telemetry/traces/")) return undefined;
	return userKeyIds(c.get("userId"));
}

// Secret scans read every user's traces and the server's log files.
queryApi.use("/secrets/*", requireRole("admin"));
queryApi.use("/secrets", requireRole("admin"));

queryApi.get("/stats/overview", async (c) => {
	const provider = getTelemetryProviderOrNull();
	if (!provider) return c.json({ error: "Telemetry not configured" }, 503);

	const today = new Date().toISOString().slice(0, 10);
	const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
	const monthAgo = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);

	const keys = visibleKeyIds(c);
	const [todayCost, weekCost, monthCost] = await Promise.all([
		provider.costByDay({ from: today, apiKeyIds: keys }),
		provider.costByDay({ from: weekAgo, apiKeyIds: keys }),
		provider.costByDay({ from: monthAgo, apiKeyIds: keys }),
	]);

	const sum = (rows: typeof todayCost) =>
		rows.reduce(
			(acc, r) => ({
				cost: acc.cost + r.total_cost_usd,
				sessions: acc.sessions + r.session_count,
				turns: acc.turns + r.total_turns,
			}),
			{ cost: 0, sessions: 0, turns: 0 },
		);

	return c.json({
		today: sum(todayCost),
		week: sum(weekCost),
		month: sum(monthCost),
	});
});

queryApi.get("/rate-limits", (c) => c.json(latestRateLimits(c.get("userId"))));

queryApi.get("/rate-limits/history", (c) => {
	const agent = c.req.query("agent");
	const window = c.req.query("window");
	if (!agent || !window) return c.json({ error: "agent and window are required" }, 400);
	return c.json(rateLimitHistory(c.get("userId"), agent, window, c.req.query("from")));
});

queryApi.get("/skills", async (c) => {
	const provider = getTelemetryProviderOrNull();
	if (!provider) return c.json({ error: "Telemetry not configured" }, 503);
	const days = Number(c.req.query("days") ?? 90);
	if (!Number.isInteger(days) || days < 1 || days > 3650) {
		return c.json({ error: "days must be between 1 and 3650" }, 400);
	}
	const userId = c.get("userId");
	const calls = await provider.skillCalls({
		apiKeyIds: userKeyIds(userId),
		from: new Date(Date.now() - days * 86_400_000).toISOString(),
	});
	return c.json(skillReports(userId, calls, days));
});

// Admins may ask for every user's sources; anyone else always gets their own.
queryApi.get("/sources", (c) => {
	const everyone = c.req.query("all") === "1" && c.get("role") === "admin";
	return c.json(listSources(everyone ? null : c.get("userId")));
});

queryApi.get("/agents", async (c) => {
	const provider = getTelemetryProviderOrNull();
	if (!provider) return c.json({ error: "Telemetry not configured" }, 503);
	return c.json(await provider.agentCounts({ apiKeyIds: visibleKeyIds(c) }));
});

queryApi.get("/stats/projects", async (c) => {
	const provider = getTelemetryProviderOrNull();
	if (!provider) return c.json({ error: "Telemetry not configured" }, 503);

	const from = c.req.query("from");
	const to = c.req.query("to");
	return c.json(
		await provider.costByProject({
			from: from ?? undefined,
			to: to ?? undefined,
			apiKeyIds: visibleKeyIds(c),
		}),
	);
});

queryApi.get("/stats/models", async (c) => {
	const provider = getTelemetryProviderOrNull();
	if (!provider) return c.json({ error: "Telemetry not configured" }, 503);

	const from = c.req.query("from");
	const to = c.req.query("to");
	return c.json(
		await provider.costByModel({
			from: from ?? undefined,
			to: to ?? undefined,
			apiKeyIds: visibleKeyIds(c),
		}),
	);
});

queryApi.get("/stats/tools", async (c) => {
	const provider = getTelemetryProviderOrNull();
	if (!provider) return c.json({ error: "Telemetry not configured" }, 503);

	const from = c.req.query("from");
	const to = c.req.query("to");
	return c.json(
		await provider.toolUsageStats({
			from: from ?? undefined,
			to: to ?? undefined,
			apiKeyIds: visibleKeyIds(c),
		}),
	);
});

queryApi.get("/stats/models/detail", async (c) => {
	const provider = getTelemetryProviderOrNull();
	if (!provider) return c.json({ error: "Telemetry not configured" }, 503);

	const from = c.req.query("from");
	const to = c.req.query("to");
	return c.json(
		await provider.modelDetails({
			from: from ?? undefined,
			to: to ?? undefined,
			apiKeyIds: visibleKeyIds(c),
		}),
	);
});

queryApi.get("/stats/daily-breakdown", async (c) => {
	const provider = getTelemetryProviderOrNull();
	if (!provider) return c.json({ error: "Telemetry not configured" }, 503);
	const by = breakdownDimensionSchema.safeParse(c.req.query("by") ?? "agent");
	if (!by.success) return c.json({ error: "by must be agent, model or project" }, 400);
	return c.json(
		await provider.dailyBreakdown(
			{
				from: c.req.query("from") ?? undefined,
				to: c.req.query("to") ?? undefined,
				apiKeyIds: visibleKeyIds(c),
			},
			by.data,
		),
	);
});

queryApi.get("/stats/daily", async (c) => {
	const provider = getTelemetryProviderOrNull();
	if (!provider) return c.json({ error: "Telemetry not configured" }, 503);

	const from = c.req.query("from");
	const to = c.req.query("to");
	return c.json(
		await provider.costByDay({
			from: from ?? undefined,
			to: to ?? undefined,
			apiKeyIds: visibleKeyIds(c),
		}),
	);
});

queryApi.get("/traces", async (c) => {
	const provider = getTelemetryProviderOrNull();
	if (!provider) return c.json({ error: "Telemetry not configured" }, 503);

	return c.json(
		await provider.listTraces({
			from: c.req.query("from") ?? undefined,
			to: c.req.query("to") ?? undefined,
			project: c.req.query("project") ?? undefined,
			model: c.req.query("model") ?? undefined,
			status: c.req.query("status") ?? undefined,
			agent: c.req.query("agent") ?? undefined,
			apiKeyIds: visibleKeyIds(c),
			limit: c.req.query("limit") ? Number(c.req.query("limit")) : undefined,
			offset: c.req.query("offset") ? Number(c.req.query("offset")) : undefined,
		}),
	);
});

queryApi.get("/sessions", async (c) => {
	const provider = getTelemetryProviderOrNull();
	if (!provider) return c.json({ error: "Telemetry not configured" }, 503);

	const traces = await provider.listTraces({
		from: c.req.query("from") ?? undefined,
		to: c.req.query("to") ?? undefined,
		project: c.req.query("project") ?? undefined,
		model: c.req.query("model") ?? undefined,
		status: c.req.query("status") ?? undefined,
		agent: c.req.query("agent") ?? undefined,
		q: c.req.query("q") || undefined,
		apiKeyIds: visibleKeyIds(c),
		limit: c.req.query("limit") ? Number(c.req.query("limit")) : undefined,
		offset: c.req.query("offset") ? Number(c.req.query("offset")) : undefined,
	});
	const stats = new Map(
		(await provider.sessionStats(traces.map((t) => t.trace_id))).map((s) => [s.trace_id, s]),
	);
	const rows: SessionRow[] = traces.flatMap((t) => {
		const s = stats.get(t.trace_id);
		return s ? [{ ...t, ...s }] : [];
	});
	return c.json(rows);
});

async function visibleTrace(c: Context<AppEnv>, provider: TelemetryProvider, traceId: string) {
	const trace = await provider.getTrace(traceId);
	const keys = visibleKeyIds(c);
	if (!trace || (keys !== undefined && !keys.includes(trace.api_key_id))) return null;
	return trace;
}

const LIVE_WINDOW_MS = 24 * 3_600_000;
const LIVE_LIMIT = 200;
const RECENT_EVENTS = 20;
const LIVE_ORDER: Record<LiveState, number> = { needs_you: 0, working: 1, idle: 2, done: 3 };

queryApi.get("/live", async (c) => {
	const provider = getTelemetryProviderOrNull();
	if (!provider) return c.json({ error: "Telemetry not configured" }, 503);
	const now = Date.now();
	const traces = await provider.listTraces({
		touchedSince: new Date(now - LIVE_WINDOW_MS).toISOString(),
		apiKeyIds: visibleKeyIds(c),
		limit: LIVE_LIMIT,
	});
	const stats = new Map(
		(await provider.sessionStats(traces.map((t) => t.trace_id))).map((s) => [s.trace_id, s]),
	);
	const sessions: LiveSession[] = [];
	for (const t of traces) {
		const s = stats.get(t.trace_id);
		if (!s) continue;
		const recent = await provider.recentEvents(t.trace_id, RECENT_EVENTS);
		const latest = recent.find((e) => e.kind !== "turn") ?? null;
		const newest = recent[0] ?? null;
		const turn = recent.find((e) => e.kind === "turn");
		const state = deriveLiveState(
			{
				status: t.status,
				latest: newest ? { kind: newest.kind, at: s.last_activity_at } : null,
			},
			now,
		);
		sessions.push({
			...t,
			...s,
			state,
			latest_event: latest,
			context_tokens:
				(turn?.input_tokens ?? 0) +
				(turn?.cache_read_tokens ?? 0) +
				(turn?.cache_create_tokens ?? 0),
		});
	}
	sessions.sort(
		(a, b) =>
			LIVE_ORDER[a.state] - LIVE_ORDER[b.state] ||
			b.last_activity_at.localeCompare(a.last_activity_at),
	);
	return c.json(sessions);
});

queryApi.get("/sessions/:traceId/events", async (c) => {
	const provider = getTelemetryProviderOrNull();
	if (!provider) return c.json({ error: "Telemetry not configured" }, 503);
	const trace = await visibleTrace(c, provider, c.req.param("traceId"));
	if (!trace) return c.json({ error: "Session not found" }, 404);

	const [stats] = await provider.sessionStats([trace.trace_id]);
	const { events, notificationCount } = await provider.sessionEvents(trace.trace_id);
	if (!stats) return c.json({ error: "Session not found" }, 404);
	const detail: SessionDetail = {
		session: { ...trace, ...stats },
		events,
		notification_count: notificationCount,
		started_by: await sessionOrigin(provider, trace.trace_id),
		codex_runs: await delegatedRuns(provider, trace.trace_id),
	};
	return c.json(detail);
});

queryApi.get("/sessions/:traceId/spans/:spanId", async (c) => {
	const provider = getTelemetryProviderOrNull();
	if (!provider) return c.json({ error: "Telemetry not configured" }, 503);
	const trace = await visibleTrace(c, provider, c.req.param("traceId"));
	if (!trace) return c.json({ error: "Session not found" }, 404);
	const span = await provider.getSpan(trace.trace_id, c.req.param("spanId"));
	if (!span) return c.json({ error: "Span not found" }, 404);
	return c.json(span);
});

queryApi.get("/traces/:traceId", async (c) => {
	const provider = getTelemetryProviderOrNull();
	if (!provider) return c.json({ error: "Telemetry not configured" }, 503);

	const traceId = c.req.param("traceId");
	const trace = await provider.getTrace(traceId);
	const keys = visibleKeyIds(c);
	if (!trace || (keys !== undefined && !keys.includes(trace.api_key_id))) {
		return c.json({ error: "Trace not found" }, 404);
	}

	const spans = await provider.getSpansForTrace(traceId);
	return c.json({ trace, spans });
});

queryApi.get("/secrets", async (c) => {
	return c.json(getCachedFindings());
});

queryApi.post("/secrets/rescan", async (c) => {
	const limit = c.req.query("limit") ? Number(c.req.query("limit")) : 100;
	const results = await scanRecentTraces(limit);
	return c.json(results);
});

queryApi.get("/secrets/scan/logs", async (c) => {
	const results = await scanLogFiles();
	return c.json(results);
});

queryApi.get("/secrets/scan/:traceId", async (c) => {
	const traceId = c.req.param("traceId");
	const findings = await scanTrace(traceId);
	return c.json({ trace_id: traceId, findings });
});

// Raw session-log events from husk-collector
ingestApi.post("/events", handleEventsIngest);
ingestApi.post("/blobs/check", handleBlobCheck);
ingestApi.put("/blobs/:sha256", handleBlobUpload);

// Mount both sub-routers
telemetryApi.route("/ingest", ingestApi);
telemetryApi.route("/", queryApi);
