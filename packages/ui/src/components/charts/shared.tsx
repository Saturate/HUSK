import { type ReactNode, useEffect, useRef, useState } from "react";
import type { DailyPoint } from "../../lib/viz/series";

export interface StackedBarsProps {
	data: DailyPoint[];
	/** Series in stacking order, bottom first; see orderKeys. */
	keys: string[];
	colors: Record<string, string>;
	labels: Record<string, string>;
	/** Axis ticks. */
	format: (value: number) => string;
	/** Exact values in the tooltip; defaults to `format`. */
	tooltipFormat?: (value: number) => string;
	ariaLabel: string;
	height?: number;
}

export const MARGIN = { top: 8, right: 8, bottom: 24, left: 52 };
/** Surface gap between stacked segments and the rounding of a bar's data end. */
export const SEGMENT_GAP = 2;
export const BAR_RADIUS = 4;
const LABEL_SPACING_PX = 56;

/** Width of an element, kept current with a ResizeObserver. */
export function useElementWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
	const ref = useRef<T>(null);
	const [width, setWidth] = useState(0);
	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		const observer = new ResizeObserver((entries) => {
			const w = entries[0]?.contentRect.width;
			if (w !== undefined) setWidth(Math.floor(w));
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, []);
	return [ref, width];
}

const SHORT_DATE = new Intl.DateTimeFormat("en", {
	month: "short",
	day: "numeric",
	timeZone: "UTC",
});
const LONG_DATE = new Intl.DateTimeFormat("en", {
	weekday: "short",
	month: "short",
	day: "numeric",
	timeZone: "UTC",
});

export function shortDate(day: string): string {
	return SHORT_DATE.format(new Date(`${day}T00:00:00Z`));
}

export function longDate(day: string): string {
	return LONG_DATE.format(new Date(`${day}T00:00:00Z`));
}

/** Show every nth day label so labels never collide at this width. */
export function labelStep(days: number, plotWidth: number): number {
	return Math.max(1, Math.ceil(days / Math.max(1, plotWidth / LABEL_SPACING_PX)));
}

/** Path for a bar with rounded top corners only (the data end), anchored at the baseline. */
export function roundedTopBar(x: number, y: number, w: number, h: number, r: number): string {
	const radius = Math.min(r, w / 2, h);
	return `M${x},${y + h}V${y + radius}Q${x},${y} ${x + radius},${y}H${x + w - radius}Q${x + w},${y} ${x + w},${y + radius}V${y + h}Z`;
}

export function ChartLegend({
	keys,
	colors,
	labels,
}: {
	keys: string[];
	colors: Record<string, string>;
	labels: Record<string, string>;
}) {
	if (keys.length < 2) return null;
	return (
		<ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
			{keys.map((k) => (
				<li key={k} className="flex items-center gap-1.5">
					<span className="h-2 w-2 rounded-[2px]" style={{ background: colors[k] }} />
					{labels[k] ?? k}
				</li>
			))}
		</ul>
	);
}

export interface TooltipState {
	x: number;
	y: number;
	point: DailyPoint;
}

export function DayTooltip({
	state,
	keys,
	colors,
	labels,
	format,
}: {
	state: TooltipState;
	keys: string[];
	colors: Record<string, string>;
	labels: Record<string, string>;
	format: (v: number) => string;
}) {
	const rows = [...keys].reverse().filter((k) => (state.point.values[k] ?? 0) > 0);
	return (
		<div
			className="pointer-events-none absolute z-10 min-w-40 -translate-x-1/2 -translate-y-full rounded-md border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-lg"
			style={{ left: state.x, top: state.y - 8 }}
			role="tooltip"
		>
			<p className="mb-1 font-medium">{longDate(state.point.date)}</p>
			<p className="mb-1 tabular-nums">Total {format(state.point.total)}</p>
			{rows.map((k) => (
				<p key={k} className="flex items-center justify-between gap-3 tabular-nums">
					<span className="flex items-center gap-1.5 text-muted-foreground">
						<span className="h-2 w-2 rounded-sm" style={{ background: colors[k] }} />
						{labels[k] ?? k}
					</span>
					{format(state.point.values[k] ?? 0)}
				</p>
			))}
			{rows.length === 0 && <p className="text-muted-foreground">Nothing that day</p>}
		</div>
	);
}

/** Title row with legend and a table toggle, so values never depend on colour alone. */
export function ChartFrame({
	title,
	keys,
	colors,
	labels,
	data,
	format,
	children,
}: {
	title: string;
	keys: string[];
	colors: Record<string, string>;
	labels: Record<string, string>;
	data: DailyPoint[];
	format: (v: number) => string;
	children: ReactNode;
}) {
	const [table, setTable] = useState(false);
	return (
		<section className="rounded-lg border bg-card p-4">
			<div className="mb-3 flex flex-wrap items-center justify-between gap-2">
				<h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
				<div className="flex flex-wrap items-center gap-4">
					<ChartLegend keys={keys} colors={colors} labels={labels} />
					<button
						type="button"
						className="rounded px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
						onClick={() => setTable(!table)}
					>
						{table ? "Chart" : "Table"}
					</button>
				</div>
			</div>
			{table ? (
				<div className="max-h-72 overflow-auto">
					<table className="w-full text-xs tabular-nums">
						<thead className="text-muted-foreground">
							<tr>
								<th className="py-1 text-left font-medium">Day</th>
								{keys.map((k) => (
									<th key={k} className="py-1 text-right font-medium">
										{labels[k] ?? k}
									</th>
								))}
								<th className="py-1 text-right font-medium">Total</th>
							</tr>
						</thead>
						<tbody>
							{data.map((d) => (
								<tr key={d.date} className="border-t border-border/60">
									<td className="py-1">{longDate(d.date)}</td>
									{keys.map((k) => (
										<td key={k} className="py-1 text-right">
											{format(d.values[k] ?? 0)}
										</td>
									))}
									<td className="py-1 text-right font-medium">{format(d.total)}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			) : (
				children
			)}
		</section>
	);
}
