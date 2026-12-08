import type { SessionRow } from "@husk/contracts";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Bot, ChevronLeft, ChevronRight, Minimize2, Search, TriangleAlert } from "lucide-react";
import { Fragment, useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { api } from "../api";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "../components/ui/select";
import { agentLabel } from "../lib/agents";
import { formatCost, formatTokens } from "../lib/format";
import {
	SESSION_GROUPINGS,
	SESSION_RANGES,
	type SessionGrouping,
	type SessionRange,
	formatElapsed,
	groupSessions,
	isWorking,
	rangeStart,
	sessionDurationMs,
} from "../lib/sessions";
import { cn, relativeTime } from "../lib/utils";
import { AGENT_ORDER, STATUS, seriesColors, useColorMode } from "../lib/viz/palette";

const PAGE_SIZE = 50;
const ALL = "__all__";
const SEARCH_DEBOUNCE_MS = 250;

const RANGE_LABELS: Record<SessionRange, string> = {
	today: "Today",
	"7d": "7 days",
	"30d": "30 days",
	all: "All",
};

const GROUP_LABELS: Record<SessionGrouping, string> = {
	none: "No grouping",
	day: "By day",
	project: "By project",
	agent: "By agent",
};

function isRange(value: string | null): value is SessionRange {
	return SESSION_RANGES.some((r) => r === value);
}

function isGrouping(value: string | null): value is SessionGrouping {
	return SESSION_GROUPINGS.some((g) => g === value);
}

function shortModel(model: string | null): string | null {
	return model ? model.replace(/^claude-/, "").replace("[1m]", "") : null;
}

function groupLabel(by: SessionGrouping, key: string): string {
	if (by === "agent") return agentLabel(key);
	if (by === "day") {
		return new Date(`${key}T12:00:00`).toLocaleDateString(undefined, {
			weekday: "short",
			month: "short",
			day: "numeric",
		});
	}
	return key;
}

function useDebounced<T>(value: T, ms: number): T {
	const [debounced, setDebounced] = useState(value);
	useEffect(() => {
		const id = setTimeout(() => setDebounced(value), ms);
		return () => clearTimeout(id);
	}, [value, ms]);
	return debounced;
}

export function TracingPage({ canSeeAll = false }: { canSeeAll?: boolean }) {
	const mode = useColorMode();
	const [searchParams, setSearchParams] = useSearchParams();
	const rangeParam = searchParams.get("range");
	const range: SessionRange = isRange(rangeParam) ? rangeParam : "7d";
	const groupParam = searchParams.get("group");
	const grouping: SessionGrouping = isGrouping(groupParam) ? groupParam : "none";
	const projectFilter = searchParams.get("project") ?? ALL;
	const agentFilter = searchParams.get("agent") ?? ALL;
	const statusFilter = searchParams.get("status") ?? ALL;
	const allUsers = canSeeAll && searchParams.get("all") === "1";

	const [search, setSearch] = useState(searchParams.get("q") ?? "");
	const q = useDebounced(search.trim(), SEARCH_DEBOUNCE_MS);
	const [page, setPage] = useState(0);
	const from = useMemo(() => rangeStart(range), [range]);

	useEffect(() => {
		setSearchParams(
			(prev) => {
				const next = new URLSearchParams(prev);
				if (q) next.set("q", q);
				else next.delete("q");
				return next;
			},
			{ replace: true },
		);
		setPage(0);
	}, [q, setSearchParams]);

	const sessionsQuery = useQuery({
		queryKey: ["sessions", from, projectFilter, agentFilter, statusFilter, q, allUsers, page],
		queryFn: () =>
			api.getSessions({
				from,
				project: projectFilter !== ALL ? projectFilter : undefined,
				agent: agentFilter !== ALL ? agentFilter : undefined,
				status: statusFilter !== ALL ? statusFilter : undefined,
				q: q || undefined,
				allUsers,
				limit: PAGE_SIZE,
				offset: page * PAGE_SIZE,
			}),
		placeholderData: keepPreviousData,
		refetchInterval: 30_000,
	});

	const projectsQuery = useQuery({
		queryKey: ["telemetry", "projects-list"],
		queryFn: () => api.getTelemetryProjects(),
	});
	const agentsQuery = useQuery({
		queryKey: ["telemetry", "agents", allUsers],
		queryFn: () => api.getAgents(allUsers),
	});

	const sessions = sessionsQuery.data ?? [];
	const groups = groupSessions(sessions, grouping);
	const agentColors = seriesColors([...AGENT_ORDER], mode);
	const projects = projectsQuery.data?.map((p) => p.project) ?? [];
	const agents = agentsQuery.data ?? [];
	const pageCost = sessions.reduce((sum, s) => sum + s.total_cost_usd, 0);
	const hasMore = sessions.length === PAGE_SIZE;

	function setParam(name: string, value: string, defaultValue: string) {
		setSearchParams((prev) => {
			const next = new URLSearchParams(prev);
			if (value === defaultValue) next.delete(name);
			else next.set(name, value);
			return next;
		});
		setPage(0);
	}

	return (
		<>
			<div className="mb-5 flex flex-wrap items-baseline justify-between gap-3">
				<h2 className="text-2xl font-semibold">
					Sessions{" "}
					{sessionsQuery.isSuccess && (
						<span className="text-sm font-normal text-muted-foreground">
							{sessions.length}
							{hasMore ? "+" : ""} shown · {formatCost(pageCost)}
						</span>
					)}
				</h2>
				{canSeeAll && (
					<Button
						variant="outline"
						size="sm"
						onClick={() => setParam("all", allUsers ? ALL : "1", ALL)}
					>
						{allUsers ? "Show only mine" : "Show all users"}
					</Button>
				)}
			</div>

			<div className="mb-4 flex flex-wrap items-center gap-2">
				<div className="relative w-full sm:w-72">
					<Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
					<Input
						type="search"
						value={search}
						onChange={(e) => setSearch(e.target.value)}
						placeholder="Search titles and projects"
						aria-label="Search sessions"
						className="pl-8"
					/>
				</div>
				<fieldset className="flex rounded-md border p-0.5 text-sm">
					<legend className="sr-only">Time range</legend>
					{SESSION_RANGES.map((r) => (
						<button
							key={r}
							type="button"
							aria-pressed={range === r}
							onClick={() => setParam("range", r, "7d")}
							className={cn(
								"rounded px-2.5 py-1",
								range === r
									? "bg-accent text-accent-foreground"
									: "text-muted-foreground hover:text-foreground",
							)}
						>
							{RANGE_LABELS[r]}
						</button>
					))}
				</fieldset>
				<FilterSelect
					label="Agent"
					value={agentFilter}
					onChange={(v) => setParam("agent", v, ALL)}
					allLabel="All agents"
					options={agents.map((a) => ({
						value: a.agent_type,
						label: `${agentLabel(a.agent_type)} (${a.session_count})`,
					}))}
				/>
				<FilterSelect
					label="Project"
					value={projectFilter}
					onChange={(v) => setParam("project", v, ALL)}
					allLabel="All projects"
					options={projects.map((p) => ({ value: p, label: p }))}
					wide
				/>
				<FilterSelect
					label="Status"
					value={statusFilter}
					onChange={(v) => setParam("status", v, ALL)}
					allLabel="Any status"
					options={[
						{ value: "active", label: "Active" },
						{ value: "ended", label: "Ended" },
					]}
				/>
				<FilterSelect
					label="Group"
					value={grouping}
					onChange={(v) => setParam("group", v, "none")}
					options={SESSION_GROUPINGS.map((g) => ({ value: g, label: GROUP_LABELS[g] }))}
				/>
			</div>

			{sessionsQuery.isLoading ? (
				<p className="text-sm text-muted-foreground">Loading sessions...</p>
			) : sessionsQuery.isError ? (
				<p className="text-sm text-destructive">Could not load sessions.</p>
			) : sessions.length === 0 ? (
				<p className="text-sm text-muted-foreground">
					No sessions {q ? `match "${q}"` : "in this range"}.
				</p>
			) : (
				<div className="overflow-x-auto rounded-lg border">
					<table className="w-full text-sm">
						<thead className="sticky top-0 z-10 bg-card text-xs text-muted-foreground">
							<tr className="border-b">
								<th className="px-3 py-2 text-left font-medium">Session</th>
								<th className="px-3 py-2 text-right font-medium">Cost</th>
								<th className="px-3 py-2 text-right font-medium">Turns</th>
								<th className="hidden lg:table-cell px-3 py-2 text-right font-medium">Tools</th>
								<th className="px-3 py-2 text-right font-medium">Tokens in / out</th>
								<th className="hidden md:table-cell px-3 py-2 text-right font-medium">
									Cache read / write
								</th>
								<th className="hidden xl:table-cell px-3 py-2 text-right font-medium">
									Peak context
								</th>
								<th className="px-3 py-2 text-right font-medium">Duration</th>
							</tr>
						</thead>
						<tbody>
							{groups.map((group) => (
								<Fragment key={group.key}>
									{grouping !== "none" && (
										<tr className="border-b bg-muted/40">
											<th
												colSpan={8}
												scope="colgroup"
												className="px-3 py-1.5 text-left text-xs font-medium"
											>
												{grouping === "agent" && (
													<span
														aria-hidden
														className="mr-1.5 inline-block h-2 w-2 rounded-full"
														style={{ background: agentColors[group.key] ?? "#8a8a86" }}
													/>
												)}
												{groupLabel(grouping, group.key)}
												<span className="ml-2 font-normal text-muted-foreground">
													{group.rows.length} · {formatCost(group.cost)}
												</span>
											</th>
										</tr>
									)}
									{group.rows.map((s) => (
										<SessionRowView
											key={s.id}
											session={s}
											agentColor={agentColors[s.agent_type ?? ""] ?? "#8a8a86"}
										/>
									))}
								</Fragment>
							))}
						</tbody>
					</table>
				</div>
			)}

			{(page > 0 || hasMore) && (
				<div className="mt-4 flex items-center justify-between">
					<span className="text-sm text-muted-foreground">Page {page + 1}</span>
					<div className="flex gap-2">
						<Button
							variant="outline"
							size="sm"
							disabled={page === 0}
							onClick={() => setPage(page - 1)}
						>
							<ChevronLeft className="mr-1 h-4 w-4" /> Prev
						</Button>
						<Button
							variant="outline"
							size="sm"
							disabled={!hasMore}
							onClick={() => setPage(page + 1)}
						>
							Next <ChevronRight className="ml-1 h-4 w-4" />
						</Button>
					</div>
				</div>
			)}
		</>
	);
}

function FilterSelect({
	label,
	value,
	onChange,
	options,
	allLabel,
	wide = false,
}: {
	label: string;
	value: string;
	onChange: (value: string) => void;
	options: { value: string; label: string }[];
	allLabel?: string;
	wide?: boolean;
}) {
	const known = value === ALL || options.some((o) => o.value === value);
	return (
		<Select value={value} onValueChange={onChange}>
			<SelectTrigger aria-label={label} className={wide ? "w-52" : "w-36"}>
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				{allLabel && <SelectItem value={ALL}>{allLabel}</SelectItem>}
				{!known && <SelectItem value={value}>{value}</SelectItem>}
				{options.map((o) => (
					<SelectItem key={o.value} value={o.value}>
						{o.label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

function SessionRowView({
	session: s,
	agentColor,
}: {
	session: SessionRow;
	agentColor: string;
}) {
	const live = isWorking(s);
	const model = shortModel(s.model);
	const meta = [s.project ?? "no project", s.git_branch, model].filter(Boolean).join(" · ");
	return (
		<tr className="relative border-b last:border-b-0 hover:bg-muted/40">
			<td className="min-w-72 max-w-0 px-3 py-2.5 lg:w-[46%]">
				<div className="flex items-center gap-2">
					<Link
						to={`/tracing/${s.trace_id}`}
						className="min-w-0 truncate font-medium after:absolute after:inset-0 after:content-[''] hover:underline focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-ring"
						title={s.title ?? undefined}
					>
						{s.title ?? <span className="text-muted-foreground">Untitled session</span>}
					</Link>
					<div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
						{live && (
							<span
								className="inline-flex items-center gap-1 font-medium"
								style={{ color: STATUS.good }}
							>
								<span aria-hidden className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
								working
							</span>
						)}
						{s.error_count > 0 && (
							<span
								className="inline-flex items-center gap-1 font-medium"
								style={{ color: STATUS.critical }}
								title={`${s.error_count} failed tool calls`}
							>
								<TriangleAlert aria-hidden className="h-3 w-3" />
								{s.error_count}
								<span className="sr-only">errors</span>
							</span>
						)}
						{s.subagent_count > 0 && (
							<span
								className="inline-flex items-center gap-1"
								title={`${s.subagent_count} subagents`}
							>
								<Bot aria-hidden className="h-3 w-3" />
								{s.subagent_count}
								<span className="sr-only">subagents</span>
							</span>
						)}
						{s.compaction_count > 0 && (
							<span
								className="inline-flex items-center gap-1"
								title={`${s.compaction_count} compactions`}
							>
								<Minimize2 aria-hidden className="h-3 w-3" />
								{s.compaction_count}
								<span className="sr-only">compactions</span>
							</span>
						)}
					</div>
				</div>
				<div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
					<span className="inline-flex shrink-0 items-center gap-1">
						<span
							aria-hidden
							className="inline-block h-2 w-2 rounded-full"
							style={{ background: agentColor }}
						/>
						{s.agent_type ? agentLabel(s.agent_type) : "Unknown agent"}
					</span>
					<span className="min-w-0 truncate" title={meta}>
						{meta}
					</span>
					<span className="shrink-0">{relativeTime(s.started_at)}</span>
				</div>
			</td>
			<td className="px-3 py-2.5 text-right font-medium tabular-nums">
				{formatCost(s.total_cost_usd)}
			</td>
			<td className="px-3 py-2.5 text-right tabular-nums text-muted-foreground">{s.total_turns}</td>
			<td className="hidden lg:table-cell px-3 py-2.5 text-right tabular-nums text-muted-foreground">
				{s.total_tool_calls}
			</td>
			<td className="whitespace-nowrap px-3 py-2.5 text-right tabular-nums text-muted-foreground">
				{formatTokens(s.total_input_tokens)} / {formatTokens(s.total_output_tokens)}
			</td>
			<td className="hidden md:table-cell whitespace-nowrap px-3 py-2.5 text-right tabular-nums text-muted-foreground">
				{formatTokens(s.total_cache_read_tokens)} / {formatTokens(s.total_cache_create_tokens)}
			</td>
			<td className="hidden xl:table-cell px-3 py-2.5 text-right tabular-nums text-muted-foreground">
				{s.context_peak_tokens > 0 ? formatTokens(s.context_peak_tokens) : "-"}
			</td>
			<td className="whitespace-nowrap px-3 py-2.5 text-right tabular-nums text-muted-foreground">
				{formatElapsed(sessionDurationMs(s))}
			</td>
		</tr>
	);
}
