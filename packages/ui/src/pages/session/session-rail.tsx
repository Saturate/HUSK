import type { SessionRow } from "@husk/contracts";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Search, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { api } from "../../api";
import { formatCost } from "../../lib/format";
import { isWorking, rangeStart } from "../../lib/sessions";
import { cn, relativeTime } from "../../lib/utils";
import { AGENT_ORDER, STATUS, seriesColors, useColorMode } from "../../lib/viz/palette";

const RAIL_LIMIT = 100;
const SEARCH_DEBOUNCE_MS = 250;

function localDay(iso: string): string {
	const d = new Date(iso);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function byLastActivityDay(rows: SessionRow[]): { key: string; rows: SessionRow[] }[] {
	const sorted = [...rows].sort((a, b) => b.last_activity_at.localeCompare(a.last_activity_at));
	const groups: { key: string; rows: SessionRow[] }[] = [];
	for (const row of sorted) {
		const key = localDay(row.last_activity_at);
		const last = groups[groups.length - 1];
		if (last?.key === key) last.rows.push(row);
		else groups.push({ key, rows: [row] });
	}
	return groups;
}

function dayLabel(key: string): string {
	const today = new Date();
	const day = new Date(`${key}T12:00:00`);
	const diff = Math.round(
		(new Date(today.getFullYear(), today.getMonth(), today.getDate(), 12).getTime() -
			day.getTime()) /
			86_400_000,
	);
	if (diff === 0) return "Today";
	if (diff === 1) return "Yesterday";
	return day.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

function RailRow({
	session: s,
	active,
	agentColor,
	view,
}: { session: SessionRow; active: boolean; agentColor: string; view: string | null }) {
	const ref = useRef<HTMLAnchorElement>(null);
	useEffect(() => {
		if (active) ref.current?.scrollIntoView({ block: "nearest" });
	}, [active]);
	const live = isWorking(s);
	return (
		<Link
			ref={ref}
			to={`/tracing/${s.trace_id}${view ? `?view=${view}` : ""}`}
			aria-current={active ? "page" : undefined}
			className={cn(
				"block rounded-md px-2.5 py-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring",
				active ? "bg-sidebar-accent text-sidebar-accent-foreground" : "hover:bg-sidebar-accent/50",
			)}
		>
			<div className="flex items-center gap-1.5">
				<span
					className="min-w-0 flex-1 truncate text-[13px] font-medium"
					title={s.title ?? undefined}
				>
					{s.title ?? "Untitled session"}
				</span>
				{live && (
					<span
						aria-label="working"
						className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full"
						style={{ background: STATUS.good }}
					/>
				)}
			</div>
			<div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
				<span
					aria-hidden
					className="h-1.5 w-1.5 shrink-0 rounded-full"
					style={{ background: agentColor }}
				/>
				<span className="min-w-0 flex-1 truncate">{s.project ?? "no project"}</span>
				{s.error_count > 0 && (
					<span
						className="inline-flex shrink-0 items-center gap-0.5"
						style={{ color: STATUS.critical }}
						title={`${s.error_count} failed tool calls`}
					>
						<TriangleAlert aria-hidden className="h-2.5 w-2.5" />
						{s.error_count}
					</span>
				)}
				<span className="shrink-0 tabular-nums">{relativeTime(s.last_activity_at)}</span>
				{s.total_cost_usd > 0 && (
					<span className="shrink-0 font-mono tabular-nums">{formatCost(s.total_cost_usd)}</span>
				)}
			</div>
		</Link>
	);
}

/** Recent sessions beside the open one, so moving between sessions keeps your place. */
export function SessionRail({ activeTraceId }: { activeTraceId: string }) {
	const mode = useColorMode();
	const [params] = useSearchParams();
	const view = params.get("view");
	const [search, setSearch] = useState("");
	const [q, setQ] = useState("");
	useEffect(() => {
		const id = setTimeout(() => setQ(search.trim()), SEARCH_DEBOUNCE_MS);
		return () => clearTimeout(id);
	}, [search]);
	const from = useMemo(() => rangeStart("30d"), []);
	const query = useQuery({
		queryKey: ["sessions", "rail", from, q],
		queryFn: () => api.getSessions({ from, q: q || undefined, limit: RAIL_LIMIT, offset: 0 }),
		placeholderData: keepPreviousData,
		refetchInterval: 30_000,
	});
	const groups = useMemo(() => byLastActivityDay(query.data ?? []), [query.data]);
	const agentColors = seriesColors([...AGENT_ORDER], mode);

	return (
		<nav aria-label="Recent sessions" className="flex h-full flex-col">
			<div className="border-b p-2">
				<div className="relative">
					<Search className="pointer-events-none absolute left-2 top-2 h-3.5 w-3.5 text-muted-foreground" />
					<input
						type="search"
						value={search}
						onChange={(e) => setSearch(e.target.value)}
						placeholder="Filter sessions"
						aria-label="Filter sessions"
						className="h-7 w-full rounded-md border bg-card pl-7 pr-2 text-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
					/>
				</div>
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5">
				{query.isLoading && <p className="p-2 text-xs text-muted-foreground">Loading...</p>}
				{query.isLoadingError && (
					<p className="p-2 text-xs text-destructive">Could not load sessions.</p>
				)}
				{query.isSuccess && groups.length === 0 && (
					<p className="p-2 text-xs text-muted-foreground">No sessions in the last 30 days.</p>
				)}
				{groups.map((g) => (
					<section key={g.key} className="mb-2">
						<h3 className="sticky top-0 z-10 bg-sidebar px-2.5 py-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground/80">
							{dayLabel(g.key)}
						</h3>
						{g.rows.map((s) => (
							<RailRow
								key={s.id}
								session={s}
								active={s.trace_id === activeTraceId}
								agentColor={agentColors[s.agent_type ?? ""] ?? "#8a8a86"}
								view={view}
							/>
						))}
					</section>
				))}
			</div>
		</nav>
	);
}
