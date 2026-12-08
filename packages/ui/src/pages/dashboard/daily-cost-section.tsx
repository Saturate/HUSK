import type { BreakdownDimension } from "@husk/contracts";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { api } from "../../api";
import { CanvasStackedBars } from "../../components/charts/canvas-stacked-bars";
import { ChartFrame } from "../../components/charts/shared";
import { SvgStackedBars } from "../../components/charts/svg-stacked-bars";
import { agentLabel } from "../../lib/agents";
import { useDesign } from "../../lib/design";
import { formatCost, formatMoneyCompact } from "../../lib/format";
import {
	AGENT_ORDER,
	OTHER_KEY,
	capSeries,
	seriesColors,
	useColorMode,
} from "../../lib/viz/palette";
import { daysBetween, orderKeys, pivotDaily } from "../../lib/viz/series";

const DAYS = 30;

function isoDay(offsetDays: number): string {
	return new Date(Date.now() - offsetDays * 86_400_000).toISOString().slice(0, 10);
}

function keyLabel(by: BreakdownDimension, key: string): string {
	if (key === OTHER_KEY) return "Other";
	if (key === "unknown") return by === "agent" ? "Unknown agent" : "Unknown";
	if (by === "agent") return agentLabel(key);
	if (by === "model") return key.replace(/^claude-/, "");
	return key;
}

export function DailyCostSection() {
	const { design } = useDesign();
	const mode = useColorMode();
	const [by, setBy] = useState<BreakdownDimension>("agent");
	const from = isoDay(DAYS - 1);
	const to = isoDay(0);

	const { data, isLoading, error } = useQuery({
		queryKey: ["telemetry", "daily-breakdown", by, from],
		queryFn: () => api.getDailyBreakdown(by, from),
	});

	const chart = useMemo(() => {
		const rows = data ?? [];
		const totals: Record<string, number> = {};
		for (const r of rows) {
			if (r.cost_usd > 0) totals[r.key] = (totals[r.key] ?? 0) + r.cost_usd;
		}
		const ordered = orderKeys(totals, by === "agent" ? AGENT_ORDER : []);
		const { keys, folded } = capSeries(ordered);
		const points = pivotDaily(
			rows.map((r) => ({
				date: r.date,
				key: folded.has(r.key) ? OTHER_KEY : r.key,
				value: r.cost_usd,
			})),
			daysBetween(from, to),
			keys,
		);
		const labels = Object.fromEntries(keys.map((k) => [k, keyLabel(by, k)]));
		return {
			keys,
			points,
			labels,
			colors: seriesColors(keys, mode),
			total: points.reduce((a, p) => a + p.total, 0),
		};
	}, [data, by, from, to, mode]);

	const Bars = design === "july" ? CanvasStackedBars : SvgStackedBars;

	return (
		<div className="mb-8">
			<div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
				<h3 className="text-lg font-medium">
					Daily cost{" "}
					<span className="text-sm font-normal text-muted-foreground">
						last {DAYS} days · {formatCost(chart.total)}
					</span>
				</h3>
				<fieldset className="flex gap-1 text-xs">
					<legend className="sr-only">Split cost by</legend>
					{(["agent", "model", "project"] as const).map((d) => (
						<button
							key={d}
							type="button"
							aria-pressed={by === d}
							onClick={() => setBy(d)}
							className={`rounded px-2 py-1 capitalize ${by === d ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:text-foreground"}`}
						>
							{d}
						</button>
					))}
				</fieldset>
			</div>
			{isLoading ? (
				<p className="text-sm text-muted-foreground">Loading...</p>
			) : error ? (
				<p className="text-sm text-destructive">Could not load daily cost.</p>
			) : (
				<ChartFrame
					title={`Cost per day by ${by}`}
					keys={chart.keys}
					colors={chart.colors}
					labels={chart.labels}
					data={chart.points}
					format={formatCost}
				>
					<Bars
						data={chart.points}
						keys={chart.keys}
						colors={chart.colors}
						labels={chart.labels}
						format={formatMoneyCompact}
						tooltipFormat={formatCost}
						ariaLabel={`Cost per day for the last ${DAYS} days, by ${by}`}
					/>
				</ChartFrame>
			)}
		</div>
	);
}
