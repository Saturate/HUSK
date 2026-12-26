import type { SessionDetail } from "@husk/contracts";
import { ChevronLeft } from "lucide-react";
import { Link } from "react-router";
import { agentLabel } from "../../lib/agents";
import { formatCost, formatTokens } from "../../lib/format";
import { formatElapsed, isWorking, sessionDurationMs } from "../../lib/sessions";
import { AGENT_ORDER, STATUS, seriesColors, useColorMode } from "../../lib/viz/palette";
import { CodexRuns, StartedBy } from "./delegation";

function Stat({ label, value, tone }: { label: string; value: string; tone?: string }) {
	return (
		<div className="whitespace-nowrap">
			<div className="text-[11px] font-medium text-muted-foreground">{label}</div>
			<div className="font-mono text-sm font-medium tabular-nums" style={{ color: tone }}>
				{value}
			</div>
		</div>
	);
}

export function SessionHeader({ detail }: { detail: SessionDetail }) {
	const { session, notification_count: notificationCount } = detail;
	const mode = useColorMode();
	const color = seriesColors([...AGENT_ORDER], mode)[session.agent_type ?? ""] ?? "#8a8a86";
	const state = isWorking(session) ? "Working" : session.status === "active" ? "Open" : "Ended";
	const model = session.model?.replace(/^claude-/, "").replace("[1m]", "");
	const meta = [session.project, session.git_branch, model].filter(Boolean).join(" · ");

	return (
		<header className="mb-4">
			<Link
				to="/tracing"
				className="mb-1.5 inline-flex items-center text-xs text-muted-foreground hover:text-foreground"
			>
				<ChevronLeft className="mr-0.5 h-3.5 w-3.5" />
				Sessions
			</Link>
			<h2
				className="truncate text-lg font-semibold leading-7 tracking-tight"
				title={session.title ?? undefined}
			>
				{session.title ?? "Untitled session"}
			</h2>
			<div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
				<span className="inline-flex items-center gap-1.5">
					<span aria-hidden className="h-2 w-2 rounded-full" style={{ background: color }} />
					{session.agent_type ? agentLabel(session.agent_type) : "Unknown agent"}
				</span>
				{meta && <span className="truncate">{meta}</span>}
				<span className="tabular-nums">{new Date(session.started_at).toLocaleString()}</span>
				<span
					className="font-medium"
					style={{ color: state === "Working" ? STATUS.good : undefined }}
				>
					{state}
				</span>
				{notificationCount > 0 && <span>{notificationCount} startup notices hidden</span>}
				{detail.started_by && <StartedBy origin={detail.started_by} />}
			</div>
			<div className="mt-3 flex flex-wrap gap-x-7 gap-y-2 rounded-lg border bg-card px-4 py-2.5">
				<Stat label="Cost" value={formatCost(session.total_cost_usd)} />
				<Stat label="Duration" value={formatElapsed(sessionDurationMs(session))} />
				<Stat label="Turns" value={String(session.total_turns)} />
				<Stat label="Tools" value={String(session.total_tool_calls)} />
				<Stat
					label="Errors"
					value={String(session.error_count)}
					tone={session.error_count > 0 ? STATUS.critical : undefined}
				/>
				<Stat
					label="Tokens in / out"
					value={`${formatTokens(session.total_input_tokens)} / ${formatTokens(session.total_output_tokens)}`}
				/>
				<Stat
					label="Cache read / write"
					value={`${formatTokens(session.total_cache_read_tokens)} / ${formatTokens(session.total_cache_create_tokens)}`}
				/>
				<Stat label="Peak context" value={formatTokens(session.context_peak_tokens)} />
				<Stat
					label="Subagents"
					value={`${session.subagent_count}${session.compaction_count > 0 ? ` · ${session.compaction_count} compact` : ""}`}
				/>
			</div>
			<CodexRuns runs={detail.codex_runs} />
		</header>
	);
}
