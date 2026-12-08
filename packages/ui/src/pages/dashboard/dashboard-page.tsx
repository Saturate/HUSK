import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router";
import { api } from "../../api";
import { ToolUsageTable } from "../../components/tool-usage-table";
import { cn } from "../../lib/utils";
import { DailyCostSection } from "./daily-cost-section";
import { KpiCards } from "./kpi-cards";
import { ModelsSection } from "./models-section";
import { ProjectsSection } from "./projects-section";
import { DASHBOARD_RANGES, type DashboardRange, isDashboardRange, isoDay } from "./range";
import { RecentMemoriesCard } from "./recent-memories-card";
import { TokenCharts } from "./token-charts";

export function DashboardPage() {
	const [params, setParams] = useSearchParams();
	const rangeParam = params.get("range");
	const range: DashboardRange = isDashboardRange(rangeParam) ? rangeParam : "30d";
	const days = DASHBOARD_RANGES[range];
	const start = isoDay(days - 1);
	const to = isoDay(0);
	const previousStart = isoDay(2 * days - 1);

	const breakdown = useQuery({
		queryKey: ["telemetry", "daily-breakdown", "agent", previousStart],
		queryFn: () => api.getDailyBreakdown("agent", previousStart),
	});
	const toolsQuery = useQuery({
		queryKey: ["telemetry", "tools", start],
		queryFn: () => api.getTelemetryTools(start),
	});
	const rows = breakdown.data ?? [];
	const current = rows.filter((r) => r.date >= start);

	return (
		<>
			<div className="mb-6 flex flex-wrap items-center justify-between gap-3">
				<h2 className="text-2xl font-semibold">Stats</h2>
				<fieldset className="flex rounded-md border p-0.5 text-sm">
					<legend className="sr-only">Range</legend>
					{(Object.keys(DASHBOARD_RANGES) as DashboardRange[]).map((r) => (
						<button
							key={r}
							type="button"
							aria-pressed={range === r}
							onClick={() =>
								setParams(
									(prev) => {
										const next = new URLSearchParams(prev);
										if (r === "30d") next.delete("range");
										else next.set("range", r);
										return next;
									},
									{ replace: true },
								)
							}
							className={cn(
								"rounded px-2.5 py-1",
								range === r
									? "bg-accent text-accent-foreground"
									: "text-muted-foreground hover:text-foreground",
							)}
						>
							Last {DASHBOARD_RANGES[r]} days
						</button>
					))}
				</fieldset>
			</div>

			{breakdown.isError ? (
				<p className="mb-8 text-sm text-destructive">Could not load totals.</p>
			) : (
				<KpiCards rows={rows} start={start} days={days} />
			)}
			<DailyCostSection days={days} />
			<TokenCharts rows={current} from={start} to={to} />
			<div className="mb-8 grid gap-6 lg:grid-cols-2">
				<ProjectsSection from={start} />
				<ModelsSection from={start} />
			</div>

			<div className="mb-8">
				<h3 className="mb-3 text-lg font-medium">Tool usage</h3>
				{toolsQuery.isLoading ? (
					<p className="text-sm text-muted-foreground">Loading...</p>
				) : (toolsQuery.data?.length ?? 0) === 0 ? (
					<p className="text-sm text-muted-foreground">No tool data in this range.</p>
				) : (
					<ToolUsageTable tools={toolsQuery.data ?? []} />
				)}
			</div>

			<RecentMemoriesCard />
		</>
	);
}
