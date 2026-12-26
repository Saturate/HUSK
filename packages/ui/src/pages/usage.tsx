import type { RateLimit } from "@husk/contracts";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Clock, Flame, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { api } from "../api";
import { CanvasUsageLine, SvgUsageLine, type UsagePoint } from "../components/charts/usage-line";
import { EmptyState } from "../components/empty-state";
import { PageHeader, SectionHeader } from "../components/page-header";
import { Segmented } from "../components/ui/segmented";
import { agentLabel, rateWindowLabel } from "../lib/agents";
import { useDesign } from "../lib/design";
import { formatCost } from "../lib/format";
import { formatElapsed } from "../lib/sessions";
import { type UsageSummary, usageSummary, withLatest } from "../lib/usage";
import { cn, relativeTime } from "../lib/utils";
import { AGENT_ORDER, STATUS, seriesColors, useColorMode } from "../lib/viz/palette";

const RANGES = { "24h": 1, "7d": 7, "30d": 30 } as const;
type Range = keyof typeof RANGES;
const RANGE_OPTIONS: { value: Range; label: string }[] = [
	{ value: "24h", label: "24h" },
	{ value: "7d", label: "7d" },
	{ value: "30d", label: "30d" },
];
const DAY_MS = 86_400_000;
const LOW_LEFT = 10;
const WARN_LEFT = 25;
const WINDOW_ORDER = ["five_hour", "seven_day", "spend"];

const SETUP_HINT: Record<string, string> = {
	"claude-code":
		"The HUSK plugin for Claude Code records limits. Install it and they appear after the next reply.",
	codex: "Codex writes limits into its session logs; they appear after the next Codex session.",
};

function leftColor(left: number): string | undefined {
	if (left <= LOW_LEFT) return STATUS.critical;
	if (left <= WARN_LEFT) return STATUS.warning;
	return undefined;
}

function clock(t: number): string {
	return new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

function segmentsOf(samples: RateLimit[]): UsagePoint[][] {
	const segments: UsagePoint[][] = [];
	let lastReset: string | null | undefined;
	for (const s of samples) {
		if (s.resets_at !== lastReset || segments.length === 0) segments.push([]);
		lastReset = s.resets_at;
		segments[segments.length - 1]?.push({ at: Date.parse(s.observed_at), value: s.used_percent });
	}
	return segments;
}

function Projection({ u }: { u: UsageSummary }) {
	if (u.windowReset) return <span>Window reset since the last sample.</span>;
	if (u.burnPerHour === null) return <span>Not enough samples for a burn rate.</span>;
	if (u.burnPerHour <= 0 || u.projectedLimitAt === null) return <span>Not rising.</span>;
	const inMs = u.projectedLimitAt - Date.now();
	if (u.hitsBeforeReset) {
		return (
			<span className="inline-flex items-center gap-1" style={{ color: STATUS.warning }}>
				<TriangleAlert aria-hidden className="h-3.5 w-3.5" />
				{inMs > 0
					? `Hits the limit in ~${formatElapsed(inMs)}, before the reset`
					: "At this rate the limit is reached"}
			</span>
		);
	}
	return <span>Lasts until the reset at this rate</span>;
}

function WindowCard({
	limit,
	samples,
	from,
	to,
	color,
}: {
	limit: RateLimit;
	samples: RateLimit[];
	from: number;
	to: number;
	color: string;
}) {
	const { design } = useDesign();
	const now = Date.now();
	const u = usageSummary(withLatest(samples, limit), now);
	if (!u) return null;
	const Line = design === "july" ? CanvasUsageLine : SvgUsageLine;
	const tone = leftColor(u.leftPercent);
	const spend = limit.window === "spend" && limit.limit_usd !== null;
	return (
		<div className="rounded-lg border bg-card p-4">
			<div className="flex flex-wrap items-baseline justify-between gap-2">
				<h4 className="text-xs font-medium text-muted-foreground">
					{rateWindowLabel(limit.window)}
				</h4>
				{u.stale && (
					<span className="text-xs text-muted-foreground" title="No sample in the last 15 minutes">
						estimate · last sample {relativeTime(new Date(u.lastSeenAt).toISOString())}
					</span>
				)}
			</div>
			<div className="mt-1 flex items-baseline gap-2">
				<span className="font-mono text-2xl font-medium tabular-nums" style={{ color: tone }}>
					{Math.round(u.leftPercent)}%
				</span>
				<span className="text-sm text-muted-foreground">left</span>
				{spend && (
					<span className="ml-auto text-xs tabular-nums text-muted-foreground">
						{formatCost(limit.used_usd ?? 0)} of {formatCost(limit.limit_usd ?? 0)}
					</span>
				)}
			</div>
			<div
				className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted"
				role="meter"
				aria-label={`${rateWindowLabel(limit.window)} used`}
				aria-valuemin={0}
				aria-valuemax={100}
				aria-valuenow={Math.round(u.usedPercent)}
			>
				<div
					className={cn("h-full rounded-full", !tone && "bg-foreground/70")}
					style={{ width: `${Math.min(100, u.usedPercent)}%`, background: tone }}
				/>
			</div>
			<div className="mt-3 space-y-1 text-xs text-muted-foreground">
				{u.resetsInMs !== null && u.resetsAt !== null && (
					<div className="flex items-center gap-1.5">
						<Clock aria-hidden className="h-3.5 w-3.5" />
						Resets in {formatElapsed(u.resetsInMs)} (at {clock(u.resetsAt)})
					</div>
				)}
				{u.burnPerHour !== null && u.burnPerHour > 0 && (
					<div className="flex items-center gap-1.5">
						<Flame aria-hidden className="h-3.5 w-3.5" />
						Burning {u.burnPerHour.toFixed(1)} points per hour
					</div>
				)}
				<div>
					<Projection u={u} />
				</div>
			</div>
			<div className="mt-3">
				{samples.length > 0 ? (
					<Line
						segments={segmentsOf(samples)}
						color={color}
						from={from}
						to={to}
						ariaLabel={`${rateWindowLabel(limit.window)} usage over time, ${samples.length} samples`}
						height={150}
					/>
				) : (
					<p className="text-xs text-muted-foreground">No samples in this range.</p>
				)}
			</div>
		</div>
	);
}

export function UsagePage() {
	const mode = useColorMode();
	const colors = seriesColors([...AGENT_ORDER], mode);
	const [range, setRange] = useState<Range>("7d");
	const to = Date.now();
	const from = to - RANGES[range] * DAY_MS;
	const fromIso = new Date(from).toISOString().slice(0, 13);

	const latest = useQuery({
		queryKey: ["rate-limits"],
		queryFn: () => api.getRateLimits(),
		refetchInterval: 60_000,
	});
	const limits = (latest.data ?? [])
		.slice()
		.sort((a, b) => WINDOW_ORDER.indexOf(a.window) - WINDOW_ORDER.indexOf(b.window));
	const histories = useQueries({
		queries: limits.map((l) => ({
			queryKey: ["rate-limit-history", l.agent, l.window, fromIso],
			queryFn: () => api.getRateLimitHistory(l.agent, l.window, new Date(from).toISOString()),
			refetchInterval: 60_000,
		})),
	});
	const agents = [
		...new Set([
			...AGENT_ORDER.filter((a) => a !== "opencode" && a !== "pi"),
			...limits.map((l) => l.agent),
		]),
	];

	return (
		<>
			<PageHeader
				title="Usage limits"
				actions={
					<Segmented
						label="History range"
						value={range}
						onChange={setRange}
						options={RANGE_OPTIONS}
					/>
				}
			/>
			{latest.isLoading ? (
				<p className="text-sm text-muted-foreground">Loading...</p>
			) : latest.isLoadingError ? (
				<p className="text-sm text-destructive">Could not load usage limits.</p>
			) : (
				<div className="space-y-8">
					{agents.map((agent) => {
						const own = limits.filter((l) => l.agent === agent);
						return (
							<section key={agent} aria-labelledby={`usage-${agent}`}>
								<SectionHeader
									id={`usage-${agent}`}
									title={
										<span className="inline-flex items-center gap-2">
											<span
												aria-hidden
												className="h-2 w-2 rounded-full"
												style={{ background: colors[agent] ?? "#8a8a86" }}
											/>
											{agentLabel(agent)}
										</span>
									}
								/>
								{own.length === 0 ? (
									<EmptyState
										className="py-8"
										title="No usage samples yet"
										hint={SETUP_HINT[agent]}
									/>
								) : (
									<div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
										{own.map((l) => {
											const i = limits.indexOf(l);
											return (
												<WindowCard
													key={`${l.agent}-${l.window}`}
													limit={l}
													samples={histories[i]?.data ?? []}
													from={from}
													to={to}
													color={colors[agent] ?? "#8a8a86"}
												/>
											);
										})}
									</div>
								)}
							</section>
						);
					})}
				</div>
			)}
		</>
	);
}
