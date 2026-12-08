import type { DailyBreakdownRow } from "@husk/contracts";
import { useMemo } from "react";
import { CanvasStackedBars } from "../../components/charts/canvas-stacked-bars";
import { ChartFrame } from "../../components/charts/shared";
import { SvgStackedBars } from "../../components/charts/svg-stacked-bars";
import { useDesign } from "../../lib/design";
import { formatTokens } from "../../lib/format";
import { slotColor, useColorMode } from "../../lib/viz/palette";
import { daysBetween, pivotDaily } from "../../lib/viz/series";

interface Measure {
	key: string;
	label: string;
	slot: number;
	value: (r: DailyBreakdownRow) => number;
}

const TOKENS: Measure[] = [
	{ key: "input", label: "Input", slot: 7, value: (r) => r.input_tokens },
	{ key: "output", label: "Output", slot: 5, value: (r) => r.output_tokens },
];
const CACHE: Measure[] = [
	{ key: "read", label: "Cache read", slot: 6, value: (r) => r.cache_read_tokens },
	{ key: "write", label: "Cache write", slot: 4, value: (r) => r.cache_create_tokens },
];

function TokenChart({
	title,
	measures,
	rows,
	from,
	to,
}: {
	title: string;
	measures: Measure[];
	rows: DailyBreakdownRow[];
	from: string;
	to: string;
}) {
	const { design } = useDesign();
	const mode = useColorMode();
	const chart = useMemo(() => {
		const keys = measures.map((m) => m.key);
		const points = pivotDaily(
			rows.flatMap((r) => measures.map((m) => ({ date: r.date, key: m.key, value: m.value(r) }))),
			daysBetween(from, to),
			keys,
		);
		return {
			keys,
			points,
			labels: Object.fromEntries(measures.map((m) => [m.key, m.label])),
			colors: Object.fromEntries(measures.map((m) => [m.key, slotColor(m.slot, mode)])),
			total: points.reduce((a, p) => a + p.total, 0),
		};
	}, [rows, measures, from, to, mode]);
	const Bars = design === "july" ? CanvasStackedBars : SvgStackedBars;
	return (
		<div className="min-w-0">
			<h3 className="mb-3 text-lg font-medium">
				{title}{" "}
				<span className="text-sm font-normal text-muted-foreground">
					{formatTokens(chart.total)}
				</span>
			</h3>
			<ChartFrame
				title={`${title} per day`}
				keys={chart.keys}
				colors={chart.colors}
				labels={chart.labels}
				data={chart.points}
				format={formatTokens}
			>
				<Bars
					data={chart.points}
					keys={chart.keys}
					colors={chart.colors}
					labels={chart.labels}
					format={formatTokens}
					ariaLabel={`${title} per day from ${from} to ${to}`}
					height={200}
				/>
			</ChartFrame>
		</div>
	);
}

/** Tokens and cache on separate charts: cache reads are often 100x the rest and would flatten them. */
export function TokenCharts({
	rows,
	from,
	to,
}: { rows: DailyBreakdownRow[]; from: string; to: string }) {
	return (
		<div className="mb-8 grid gap-6 lg:grid-cols-2">
			<TokenChart title="Tokens in and out" measures={TOKENS} rows={rows} from={from} to={to} />
			<TokenChart title="Cache" measures={CACHE} rows={rows} from={from} to={to} />
		</div>
	);
}
