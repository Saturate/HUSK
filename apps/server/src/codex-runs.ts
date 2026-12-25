import type { DelegatedRun, SessionOrigin } from "@husk/contracts";
import { getDb } from "./db.js";
import type { TelemetryProvider } from "./telemetry.js";

const LAUNCH_LOOKBACK_MS = 60_000;
const CLOCK_SLACK_MS = 1000;

const HEREDOC = /<<-?\s*(["']?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\n|$)/g;
const PROCESS_LOOKUP = /\bp(?:grep|kill)\b[^\n;|&]*/g;
const CODEX_EXEC = /(?:^|[\s;&|(/])codex\s+(?:-[^\n;&|]*\s)?(?:exec|e|review)\b(?![^\n;&|]*--help)/;
const COMPANION_TASK = /codex-companion\.mjs["']?\s+(?:task|review|adversarial-review)\b/;

export function launchesCodex(command: string): boolean {
	const executed = command.replace(HEREDOC, "$3\n").replace(PROCESS_LOOKUP, "");
	return CODEX_EXEC.test(executed) || COMPANION_TASK.test(executed);
}

interface SpanKey {
	apiKeyId: string;
	traceId: string;
	spanId: string;
	startedAt: string;
}

export function recordCodexLaunch(launch: SpanKey): void {
	getDb()
		.query(
			"INSERT OR IGNORE INTO codex_launches (trace_id, span_id, api_key_id, started_at) VALUES (?, ?, ?, ?)",
		)
		.run(launch.traceId, launch.spanId, launch.apiKeyId, launch.startedAt);
}

export function recordCodexRun(run: Omit<SpanKey, "spanId">): void {
	getDb()
		.query("INSERT OR IGNORE INTO codex_runs (trace_id, api_key_id, started_at) VALUES (?, ?, ?)")
		.run(run.traceId, run.apiKeyId, run.startedAt);
}

interface Launch {
	trace_id: string;
	span_id: string;
	started_at: string;
}

const shifted = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();

/** Codex doesn't record who started it, so the latest launch just before the run is taken. */
function launchOf(run: { trace_id: string; started_at: string }): Launch | null {
	const launches = getDb()
		.query<Launch, [string, string, string]>(
			`SELECT l.trace_id, l.span_id, l.started_at FROM codex_launches l
			 JOIN api_keys lk ON lk.id = l.api_key_id
			 WHERE lk.user_id = (SELECT k.user_id FROM codex_runs r JOIN api_keys k ON k.id = r.api_key_id WHERE r.trace_id = ?)
			   AND l.started_at BETWEEN ? AND ?
			 ORDER BY l.started_at DESC`,
		)
		.all(
			run.trace_id,
			shifted(run.started_at, -LAUNCH_LOOKBACK_MS),
			shifted(run.started_at, CLOCK_SLACK_MS),
		);
	const [latest] = launches;
	const isAmbiguous = launches.some((l) => l.trace_id !== latest?.trace_id);
	return latest && !isAmbiguous ? latest : null;
}

export async function sessionOrigin(
	provider: TelemetryProvider,
	traceId: string,
): Promise<SessionOrigin | null> {
	const run = getDb()
		.query<{ trace_id: string; started_at: string }, [string]>(
			"SELECT trace_id, started_at FROM codex_runs WHERE trace_id = ?",
		)
		.get(traceId);
	const launch = run && launchOf(run);
	const parent = launch && (await provider.getTrace(launch.trace_id));
	if (!launch || !parent) return null;
	return { trace_id: parent.trace_id, span_id: launch.span_id, title: parent.title };
}

export async function delegatedRuns(
	provider: TelemetryProvider,
	traceId: string,
): Promise<DelegatedRun[]> {
	const first = getDb()
		.query<{ started_at: string | null }, [string]>(
			"SELECT MIN(started_at) AS started_at FROM codex_launches WHERE trace_id = ?",
		)
		.get(traceId)?.started_at;
	if (!first) return [];
	const candidates = getDb()
		.query<{ trace_id: string; started_at: string }, [string]>(
			"SELECT trace_id, started_at FROM codex_runs WHERE started_at >= ? ORDER BY started_at",
		)
		.all(shifted(first, -CLOCK_SLACK_MS));
	const runs: DelegatedRun[] = [];
	for (const candidate of candidates) {
		const launch = launchOf(candidate);
		if (launch?.trace_id !== traceId) continue;
		const run = await provider.getTrace(candidate.trace_id);
		if (!run) continue;
		runs.push({
			trace_id: run.trace_id,
			span_id: launch.span_id,
			title: run.title,
			model: run.model,
			started_at: run.started_at,
			total_turns: run.total_turns,
			total_tool_calls: run.total_tool_calls,
		});
	}
	return runs;
}
