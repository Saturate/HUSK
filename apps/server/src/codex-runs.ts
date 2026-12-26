import type { DelegatedRun, SessionOrigin } from "@husk/contracts";
import { getDb } from "./db.js";
import type { TelemetryProvider } from "./telemetry.js";

const LAUNCH_LOOKBACK_MS = 60_000;
const CLOCK_SLACK_MS = 1000;

const MAX_COMMAND_CHARS = 1024 * 1024;

const HEREDOC_START = /(?<!<)<<-?[ \t]*(["']?)(\w+)\1/g;
const PROCESS_LOOKUP = /\bp(?:grep|kill)\b[^\n;|&]*/g;
const COMMAND_SEPARATOR = /[\n;&|]/;
const CODEX_WORD = /(?:^|[(/])codex$/;
const RUN_WORD = /^(?:exec|e|review)\b/;
const COMPANION_TASK = /codex-companion\.mjs["']?\s+(?:task|review|adversarial-review)\b/;

function withoutHeredocBodies(command: string): string {
	const lines = command.split("\n");
	const lastIndexOf = new Map(lines.map((line, i) => [line.trim(), i]));
	const kept: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? "";
		kept.push(line);
		for (const [, , terminator = ""] of line.matchAll(HEREDOC_START)) {
			const isTerminated = (lastIndexOf.get(terminator) ?? -1) > i;
			if (!isTerminated) continue;
			do i++;
			while (lines[i]?.trim() !== terminator);
		}
	}
	return kept.join("\n");
}

function runsCodex(simpleCommand: string): boolean {
	let expects: "codex" | "subcommand" | "option or subcommand" = "codex";
	let runs = false;
	for (const word of simpleCommand.split(/\s+/)) {
		if (expects !== "codex" && RUN_WORD.test(word)) runs = true;
		else if (expects === "option or subcommand")
			expects = word.startsWith("-") ? "subcommand" : "codex";
		if (expects === "codex" && CODEX_WORD.test(word)) expects = "option or subcommand";
		if (word.includes("--help")) runs = false;
	}
	return runs;
}

export function launchesCodex(command: string): boolean {
	if (!command.includes("codex")) return false;
	const executed = withoutHeredocBodies(command.slice(0, MAX_COMMAND_CHARS)).replace(
		PROCESS_LOOKUP,
		"",
	);
	return COMPANION_TASK.test(executed) || executed.split(COMMAND_SEPARATOR).some(runsCodex);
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
