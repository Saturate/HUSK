import type { LiveSession, LiveState } from "@husk/contracts";
import { useQuery } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Link } from "react-router";
import { api } from "../api";
import { RefreshNotice } from "../components/refresh-notice";
import { agentLabel } from "../lib/agents";
import { formatCost, formatTokens } from "../lib/format";
import { boardHeadline, byOldestWait, stopwatch, waitTint } from "../lib/live";
import { isHarnessText, promptLine } from "../lib/prompt-text";
import { contextWindow, formatAgo } from "../lib/sessions";
import { cn, relativeTime } from "../lib/utils";
import { AGENT_ORDER, STATUS, seriesColors, useColorMode } from "../lib/viz/palette";

const REFRESH_MS = 5_000;
const TICK_MS = 1_000;
const CONTEXT_WARN = 0.8;
const UNKNOWN_AGENT = "#8a8a86";

const LANES: Record<LiveState, { label: string; hint: string; color: string }> = {
	needs_you: {
		label: "Needs you",
		hint: "Finished a turn or asked for permission",
		color: "#e69f00",
	},
	working: { label: "Working", hint: "Activity in the last 2 minutes", color: "#009e73" },
	idle: { label: "Parked", hint: "Quiet for 2 to 30 minutes", color: "#56b4e9" },
	done: {
		label: "Ended · 24h",
		hint: "Ended in the last 24 hours",
		color: "var(--muted-foreground)",
	},
};

function useClock(): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const id = setInterval(() => setNow(Date.now()), TICK_MS);
		return () => clearInterval(id);
	}, []);
	return now;
}

function latestLine(s: LiveSession): { label: string; text: string; mono: boolean } | null {
	const e = s.latest_event;
	if (!e) return null;
	if (e.kind === "tool")
		return { label: e.tool_name ?? "tool", text: e.input_preview ?? "", mono: true };
	if (e.kind === "reply")
		return { label: "Said", text: e.text?.split("\n").find((l) => l.trim()) ?? "", mono: false };
	if (e.kind === "prompt") {
		const label = isHarnessText(e.text ?? "") ? "Harness" : "You";
		return { label, text: promptLine(e.text), mono: false };
	}
	if (e.kind === "subagent")
		return { label: "Subagent", text: e.text?.split("\n")[0] ?? "", mono: false };
	if (e.kind === "compaction") return { label: "Context", text: "compacted", mono: false };
	return { label: e.kind, text: e.name, mono: false };
}

function LatestLine({ session, className }: { session: LiveSession; className?: string }) {
	const line = latestLine(session);
	if (!line?.text) return null;
	return (
		<p className={cn("text-xs text-muted-foreground", className)}>
			<span className="font-medium text-foreground/80">{line.label}: </span>
			<span className={cn(line.mono && "font-mono")}>{line.text}</span>
		</p>
	);
}

function ContextGauge({ session }: { session: LiveSession }) {
	if (session.context_tokens === 0) return null;
	const window = contextWindow(session.model, session.context_tokens);
	const share = Math.min(1, session.context_tokens / window);
	const high = share >= CONTEXT_WARN;
	return (
		<span
			className="inline-flex items-center gap-1.5"
			title={`${formatTokens(session.context_tokens)} of about ${formatTokens(window)} context`}
		>
			<span className="h-1 w-12 overflow-hidden rounded-full bg-muted">
				<span
					className="block h-full rounded-full bg-foreground/50"
					style={{ width: `${share * 100}%`, background: high ? STATUS.serious : undefined }}
				/>
			</span>
			<span className="font-mono tabular-nums">{Math.round(share * 100)}%</span>
		</span>
	);
}

function Meta({ session: s, agentColor }: { session: LiveSession; agentColor: string }) {
	return (
		<div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
			<span
				aria-hidden
				className="h-2 w-2 shrink-0 rounded-full"
				style={{ background: agentColor }}
			/>
			<span className="shrink-0">{s.agent_type ? agentLabel(s.agent_type) : "Unknown"}</span>
			<span className="min-w-0 truncate">· {s.project ?? "no project"}</span>
		</div>
	);
}

function Figures({ session: s, showContext }: { session: LiveSession; showContext: boolean }) {
	return (
		<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
			<span className="font-mono tabular-nums">{formatCost(s.total_cost_usd)}</span>
			{s.error_count > 0 && (
				<span className="inline-flex items-center gap-1" style={{ color: STATUS.critical }}>
					<TriangleAlert aria-hidden className="h-3 w-3" />
					<span className="font-mono tabular-nums">{s.error_count}</span>
					<span className="sr-only">failed tool calls</span>
				</span>
			)}
			{showContext && <ContextGauge session={s} />}
		</div>
	);
}

function SessionLink({ session: s, className }: { session: LiveSession; className?: string }) {
	return (
		<Link
			to={`/tracing/${s.trace_id}`}
			className={cn(
				"font-medium outline-none after:absolute after:inset-0 after:content-[''] hover:underline focus-visible:after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring",
				className,
			)}
		>
			{s.title ?? "Untitled session"}
		</Link>
	);
}

function WaitingTile({
	session: s,
	agentColor,
	now,
}: { session: LiveSession; agentColor: string; now: number }) {
	const waited = now - Date.parse(s.last_activity_at);
	const tint = waitTint(waited);
	return (
		<article
			className="relative flex gap-4 overflow-hidden rounded-lg border p-4 pl-5 text-sm hover:border-foreground/30"
			style={{ background: `color-mix(in srgb, ${tint} 7%, var(--card))` }}
		>
			<span aria-hidden className="absolute inset-y-0 left-0 w-1" style={{ background: tint }} />
			<div className="shrink-0">
				<div
					className="font-mono text-3xl font-medium leading-none tabular-nums"
					style={{ color: tint }}
				>
					{stopwatch(waited)}
				</div>
				<div className="mt-1.5 text-[10px] font-semibold uppercase tracking-[0.15em] text-muted-foreground">
					Waiting
				</div>
			</div>
			<div className="min-w-0 flex-1 space-y-1.5">
				<Meta session={s} agentColor={agentColor} />
				<SessionLink session={s} className="line-clamp-1" />
				<LatestLine session={s} className="line-clamp-2" />
				<Figures session={s} showContext />
			</div>
		</article>
	);
}

function WorkingCard({
	session: s,
	agentColor,
	now,
}: { session: LiveSession; agentColor: string; now: number }) {
	return (
		<article className="relative space-y-1.5 rounded-lg border bg-card p-3 text-sm hover:border-foreground/30">
			<div className="flex items-center gap-2">
				<div className="min-w-0 flex-1">
					<Meta session={s} agentColor={agentColor} />
				</div>
				<span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
					{formatAgo(now - Date.parse(s.last_activity_at))}
				</span>
			</div>
			<SessionLink session={s} className="line-clamp-2" />
			<LatestLine session={s} className="line-clamp-2" />
			<Figures session={s} showContext />
		</article>
	);
}

function QuietRow({ session: s, agentColor }: { session: LiveSession; agentColor: string }) {
	const when = s.state === "done" ? (s.ended_at ?? s.last_activity_at) : s.last_activity_at;
	return (
		<li className="relative flex items-center gap-3 px-3 py-2 text-sm hover:bg-muted/50">
			<span
				aria-hidden
				className="h-2 w-2 shrink-0 rounded-full"
				style={{ background: agentColor }}
			/>
			<span className="w-40 shrink-0 truncate text-xs text-muted-foreground">
				{s.project ?? "no project"}
			</span>
			<span className="min-w-0 flex-1 truncate">
				<SessionLink session={s} />
			</span>
			{s.error_count > 0 && (
				<span
					className="inline-flex shrink-0 items-center gap-1 text-xs"
					style={{ color: STATUS.critical }}
				>
					<TriangleAlert aria-hidden className="h-3 w-3" />
					<span className="font-mono tabular-nums">{s.error_count}</span>
					<span className="sr-only">failed tool calls</span>
				</span>
			)}
			<span className="w-28 shrink-0 whitespace-nowrap text-right text-xs tabular-nums text-muted-foreground">
				{relativeTime(when)}
			</span>
			<span className="w-16 shrink-0 text-right font-mono text-xs tabular-nums text-muted-foreground">
				{formatCost(s.total_cost_usd)}
			</span>
		</li>
	);
}

function Lane({
	state,
	count,
	children,
}: { state: LiveState; count: number; children: ReactNode }) {
	const lane = LANES[state];
	return (
		<section aria-labelledby={`lane-${state}`} className="space-y-3">
			<header className="flex items-center gap-2.5" title={lane.hint}>
				<span aria-hidden className="h-0.5 w-3.5 rounded-full" style={{ background: lane.color }} />
				<h3
					id={`lane-${state}`}
					className="text-[11px] font-semibold uppercase tracking-[0.18em]"
					style={{ color: lane.color }}
				>
					{lane.label}
				</h3>
				<span className="font-mono text-xs tabular-nums text-muted-foreground">{count}</span>
				<span aria-hidden className="h-px flex-1 bg-border" />
			</header>
			{children}
		</section>
	);
}

export function NowPage() {
	const mode = useColorMode();
	const agentColors = seriesColors([...AGENT_ORDER], mode);
	const colorOf = (s: LiveSession) => agentColors[s.agent_type ?? ""] ?? UNKNOWN_AGENT;
	const now = useClock();
	const { data, isLoading, isLoadingError, isRefetchError } = useQuery({
		queryKey: ["live"],
		queryFn: () => api.getLive(),
		refetchInterval: REFRESH_MS,
		refetchIntervalInBackground: false,
	});
	const sessions = data ?? [];
	const of = (state: LiveState) => sessions.filter((s) => s.state === state);
	const waiting = of("needs_you").sort(byOldestWait);
	const working = of("working");
	const parked = of("idle");
	const ended = of("done");
	const quiet: { state: LiveState; rows: LiveSession[] }[] = [
		{ state: "idle", rows: parked },
		{ state: "done", rows: ended },
	];
	const headline = boardHeadline({ needs_you: waiting.length, working: working.length });

	return (
		<div className="space-y-8">
			<header className="space-y-2">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<span className="text-[11px] font-semibold uppercase tracking-[0.2em] text-muted-foreground">
						Now
					</span>
					<span className="text-xs text-muted-foreground">
						Updates every {REFRESH_MS / 1000}s · read only, HUSK does not control agents
					</span>
				</div>
				{data && (
					<h2 className="text-3xl font-semibold tracking-tight" aria-live="polite">
						{headline.count !== null && (
							<span className="font-mono tabular-nums" style={{ color: LANES.needs_you.color }}>
								{headline.count}{" "}
							</span>
						)}
						{headline.text}
					</h2>
				)}
				{isRefetchError && <RefreshNotice />}
			</header>
			{isLoading ? (
				<p className="text-sm text-muted-foreground">Loading...</p>
			) : isLoadingError ? (
				<p className="text-sm text-destructive">Could not load live sessions.</p>
			) : (
				<>
					<Lane state="needs_you" count={waiting.length}>
						{waiting.length === 0 ? (
							<p className="rounded-lg border border-dashed px-4 py-3 text-xs text-muted-foreground">
								Nothing waiting.
							</p>
						) : (
							<div className="grid gap-3 lg:grid-cols-2">
								{waiting.map((s) => (
									<WaitingTile key={s.trace_id} session={s} agentColor={colorOf(s)} now={now} />
								))}
							</div>
						)}
					</Lane>
					{working.length > 0 && (
						<Lane state="working" count={working.length}>
							<div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
								{working.map((s) => (
									<WorkingCard key={s.trace_id} session={s} agentColor={colorOf(s)} now={now} />
								))}
							</div>
						</Lane>
					)}
					{quiet.map(
						({ state, rows }) =>
							rows.length > 0 && (
								<Lane key={state} state={state} count={rows.length}>
									<ul className="divide-y overflow-hidden rounded-lg border bg-card">
										{rows.map((s) => (
											<QuietRow key={s.trace_id} session={s} agentColor={colorOf(s)} />
										))}
									</ul>
								</Lane>
							),
					)}
				</>
			)}
		</div>
	);
}
