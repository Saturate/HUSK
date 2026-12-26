import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router";
import { api } from "../../api";
import { EmptyState } from "../../components/empty-state";
import { PageHeader, SectionHeader } from "../../components/page-header";
import { ToolUsageTable } from "../../components/tool-usage-table";
import { Segmented } from "../../components/ui/segmented";
import { DailyCostSection } from "./daily-cost-section";
import { KpiCards } from "./kpi-cards";
import { ModelsSection } from "./models-section";
import { ProjectsSection } from "./projects-section";
import { DASHBOARD_RANGES, type DashboardRange, isDashboardRange, isoDay } from "./range";
import { RecentMemoriesCard } from "./recent-memories-card";
import { TokenCharts } from "./token-charts";

const RANGE_KEYS: DashboardRange[] = ["7d", "30d", "90d"];
const RANGE_OPTIONS = RANGE_KEYS.map((r) => ({
	value: r,
	label: `Last ${DASHBOARD_RANGES[r]} days`,
}));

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
			<PageHeader
				title="Stats"
				actions={
					<Segmented
						label="Range"
						value={range}
						onChange={(r) =>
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
						options={RANGE_OPTIONS}
					/>
				}
			/>

			{breakdown.isLoadingError ? (
				<p className="mb-8 text-sm text-destructive">Could not load totals.</p>
			) : (
				<KpiCards rows={breakdown.data ?? null} start={start} days={days} />
			)}
			<DailyCostSection days={days} />
			{breakdown.data && <TokenCharts rows={current} from={start} to={to} />}
			<div className="mb-8 grid gap-6 lg:grid-cols-2">
				<ProjectsSection from={start} />
				<ModelsSection from={start} />
			</div>

			<div className="mb-8">
				<SectionHeader title="Tool usage" />
				{toolsQuery.isLoading ? (
					<p className="text-sm text-muted-foreground">Loading...</p>
				) : toolsQuery.isLoadingError ? (
					<p className="text-sm text-destructive">Could not load tool usage.</p>
				) : (toolsQuery.data?.length ?? 0) === 0 ? (
					<EmptyState className="py-8" title="No tool calls in this range" />
				) : (
					<div className="rounded-lg border bg-card">
						<ToolUsageTable tools={toolsQuery.data ?? []} />
					</div>
				)}
			</div>

			<RecentMemoriesCard />
		</>
	);
}
