import type { LiveSession, LiveState } from "@husk/contracts";
import { useQuery } from "@tanstack/react-query";
import { CircleCheck, Hand, Loader, Moon, TriangleAlert } from "lucide-react";
import type { ComponentType } from "react";
import { Link } from "react-router";
import { api } from "../api";
import { agentLabel } from "../lib/agents";
import { formatCost, formatTokens } from "../lib/format";
import { contextWindow, formatElapsed } from "../lib/sessions";
import { cn, relativeTime } from "../lib/utils";
import { AGENT_ORDER, STATUS, seriesColors, useColorMode } from "../lib/viz/palette";

const REFRESH_MS = 5_000;

const COLUMNS: {
	state: LiveState;
	label: string;
	hint: string;
	icon: ComponentType<{ className?: string; style?: React.CSSProperties }>;
	color?: string;
}[] = [
	{
		state: "needs_you",
		label: "Needs you",
		hint: "Finished a turn or asked for permission",
		icon: Hand,
		color: STATUS.warning,
	},
	{
		state: "working",
		label: "Working",
		hint: "Activity in the last 2 minutes",
		icon: Loader,
		color: STATUS.good,
	},
	{ state: "idle", label: "Idle", hint: "Quiet for 2 to 30 minutes", icon: Moon },
	{ state: "done", label: "Done", hint: "Ended in the last 24 hours", icon: CircleCheck },
];

const CONTEXT_WARN = 0.8;

function latestLine(s: LiveSession): { label: string; text: string; mono: boolean } | null {
	const e = s.latest_event;
	if (!e) return null;
	if (e.kind === "tool")
		return { label: e.tool_name ?? "tool", text: e.input_preview ?? "", mono: true };
	if (e.kind === "reply")
		return { label: "Said", text: e.text?.split("\n").find((l) => l.trim()) ?? "", mono: false };
	if (e.kind === "prompt") return { label: "You", text: e.text?.split("\n")[0] ?? "", mono: false };
	if (e.kind === "subagent")
		return { label: "Subagent", text: e.text?.split("\n")[0] ?? "", mono: false };
	if (e.kind === "compaction") return { label: "Context", text: "compacted", mono: false };
	return { label: e.kind, text: e.name, mono: false };
}

function ContextGauge({ session }: { session: LiveSession }) {
	const window = contextWindow(session.model, session.context_tokens);
	const share = Math.min(1, session.context_tokens / window);
	if (session.context_tokens === 0) return null;
	const high = share >= CONTEXT_WARN;
	return (
		<div
			className="flex items-center gap-2"
			title={`${formatTokens(session.context_tokens)} of about ${formatTokens(window)} context`}
		>
			<div className="h-1.5 w-16 overflow-hidden rounded-full bg-muted">
				<div
					className="h-full rounded-full bg-foreground/60"
					style={{ width: `${share * 100}%`, background: high ? STATUS.serious : undefined }}
				/>
			</div>
			<span className="tabular-nums">{Math.round(share * 100)}% context</span>
		</div>
	);
}

function Card({
	session: s,
	agentColor,
	now,
}: { session: LiveSession; agentColor: string; now: number }) {
	const line = latestLine(s);
	const since = now - Date.parse(s.last_activity_at);
	return (
		<article className="relative rounded-lg border bg-card p-3 text-sm hover:border-foreground/30">
			<div className="flex items-center gap-1.5 text-xs text-muted-foreground">
				<span
					aria-hidden
					className="h-2 w-2 shrink-0 rounded-full"
					style={{ background: agentColor }}
				/>
				<span className="shrink-0">{s.agent_type ? agentLabel(s.agent_type) : "Unknown"}</span>
				<span className="min-w-0 truncate">· {s.project ?? "no project"}</span>
			</div>
			<Link
				to={`/tracing/${s.trace_id}`}
				className="mt-1 line-clamp-2 font-medium after:absolute after:inset-0 after:content-[''] hover:underline"
			>
				{s.title ?? "Untitled session"}
			</Link>
			{line?.text && (
				<p className="mt-1.5 line-clamp-2 text-xs text-muted-foreground">
					<span className="font-medium text-foreground/80">{line.label}: </span>
					<span className={cn(line.mono && "font-mono")}>{line.text}</span>
				</p>
			)}
			<div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
				{s.state === "needs_you" ? (
					<span className="font-medium" style={{ color: STATUS.warning }}>
						waiting {formatElapsed(since)}
					</span>
				) : s.state === "done" ? (
					<span>ended {relativeTime(s.ended_at ?? s.last_activity_at)}</span>
				) : (
					<span>active {formatElapsed(since)} ago</span>
				)}
				<span className="tabular-nums">{formatCost(s.total_cost_usd)}</span>
				{s.error_count > 0 && (
					<span className="inline-flex items-center gap-1" style={{ color: STATUS.critical }}>
						<TriangleAlert aria-hidden className="h-3 w-3" />
						{s.error_count}
						<span className="sr-only">errors</span>
					</span>
				)}
				{s.state !== "done" && <ContextGauge session={s} />}
			</div>
		</article>
	);
}

export function NowPage() {
	const mode = useColorMode();
	const agentColors = seriesColors([...AGENT_ORDER], mode);
	const { data, isLoading, error, dataUpdatedAt } = useQuery({
		queryKey: ["live"],
		queryFn: () => api.getLive(),
		refetchInterval: REFRESH_MS,
		refetchIntervalInBackground: false,
	});
	const sessions = data ?? [];
	const now = dataUpdatedAt || Date.now();

	return (
		<>
			<div className="mb-5 flex flex-wrap items-baseline justify-between gap-2">
				<h2 className="text-2xl font-semibold">Now</h2>
				<span className="text-xs text-muted-foreground">
					Updates every {REFRESH_MS / 1000}s · read only, HUSK does not control agents
				</span>
			</div>
			{isLoading ? (
				<p className="text-sm text-muted-foreground">Loading...</p>
			) : error ? (
				<p className="text-sm text-destructive">Could not load live sessions.</p>
			) : (
				<div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
					{COLUMNS.map((col) => {
						const cards = sessions.filter((s) => s.state === col.state);
						const Icon = col.icon;
						return (
							<section key={col.state} aria-labelledby={`col-${col.state}`} className="min-w-0">
								<header className="mb-2 flex items-center gap-2">
									<Icon aria-hidden className="h-4 w-4" style={{ color: col.color }} />
									<h3 id={`col-${col.state}`} className="text-sm font-medium">
										{col.label}
									</h3>
									<span className="text-xs tabular-nums text-muted-foreground">{cards.length}</span>
								</header>
								<p className="mb-2 text-[11px] text-muted-foreground">{col.hint}</p>
								<div className="space-y-2">
									{cards.length === 0 ? (
										<p className="rounded-lg border border-dashed p-3 text-xs text-muted-foreground">
											Nothing here.
										</p>
									) : (
										cards.map((s) => (
											<Card
												key={s.trace_id}
												session={s}
												agentColor={agentColors[s.agent_type ?? ""] ?? "#8a8a86"}
												now={now}
											/>
										))
									)}
								</div>
							</section>
						);
					})}
				</div>
			)}
		</>
	);
}
