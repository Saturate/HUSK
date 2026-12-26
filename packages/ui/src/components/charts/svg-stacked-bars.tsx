import { scaleBand, scaleLinear } from "d3-scale";
import { useState } from "react";
import {
	BAR_RADIUS,
	DayTooltip,
	MARGIN,
	SEGMENT_GAP,
	type StackedBarsProps,
	type TooltipState,
	labelStep,
	roundedTopBar,
	shortDate,
	useElementWidth,
} from "./shared";

export function SvgStackedBars({
	data,
	keys,
	colors,
	labels,
	format,
	tooltipFormat,
	ariaLabel,
	height = 220,
}: StackedBarsProps) {
	const [ref, width] = useElementWidth<HTMLDivElement>();
	const [hover, setHover] = useState<TooltipState | null>(null);
	const plotW = Math.max(0, width - MARGIN.left - MARGIN.right);
	const plotH = height - MARGIN.top - MARGIN.bottom;

	const x = scaleBand<string>()
		.domain(data.map((d) => d.date))
		.range([0, plotW])
		.paddingInner(0.25)
		.paddingOuter(0.1);
	const max = Math.max(...data.map((d) => d.total), 0);
	const y = scaleLinear()
		.domain([0, max > 0 ? max : 1])
		.nice(4)
		.range([plotH, 0]);
	const ticks = y.ticks(4);
	const step = labelStep(data.length, plotW);

	return (
		<div ref={ref} className="relative w-full" onMouseLeave={() => setHover(null)}>
			{width > 0 && (
				<svg width={width} height={height} role="img" aria-label={ariaLabel}>
					<g transform={`translate(${MARGIN.left},${MARGIN.top})`}>
						{ticks.map((t) => (
							<g key={t} transform={`translate(0,${y(t)})`}>
								<line x2={plotW} className="stroke-border" strokeOpacity={t === 0 ? 1 : 0.6} />
								<text
									x={-8}
									dy="0.32em"
									textAnchor="end"
									className="fill-muted-foreground tabular-nums"
									fontSize={10.5}
								>
									{format(t)}
								</text>
							</g>
						))}
						{data.map((d, i) => {
							const bx = x(d.date) ?? 0;
							const bw = x.bandwidth();
							let top = plotH;
							const visible = keys.filter((k) => (d.values[k] ?? 0) > 0);
							const dimmed = hover !== null && hover.point.date !== d.date;
							return (
								<g key={d.date} opacity={dimmed ? 0.45 : 1}>
									{visible.map((k, j) => {
										const h = plotH - y(d.values[k] ?? 0);
										top -= h;
										const isTop = j === visible.length - 1;
										const drawH = Math.max(0, isTop ? h : h - SEGMENT_GAP);
										return isTop ? (
											<path
												key={k}
												d={roundedTopBar(bx, top, bw, drawH, BAR_RADIUS)}
												fill={colors[k]}
											/>
										) : (
											<rect
												key={k}
												x={bx}
												y={top + SEGMENT_GAP}
												width={bw}
												height={drawH}
												fill={colors[k]}
											/>
										);
									})}
									{i % step === 0 && (
										<text
											x={bx + bw / 2}
											y={plotH + 16}
											textAnchor="middle"
											className="fill-muted-foreground"
											fontSize={10.5}
										>
											{shortDate(d.date)}
										</text>
									)}
									<rect
										x={bx - (x.step() - bw) / 2}
										y={0}
										width={x.step()}
										height={plotH}
										fill="transparent"
										onMouseEnter={() =>
											setHover({ x: MARGIN.left + bx + bw / 2, y: MARGIN.top + top, point: d })
										}
									/>
								</g>
							);
						})}
					</g>
				</svg>
			)}
			{hover && (
				<DayTooltip
					state={hover}
					keys={keys}
					colors={colors}
					labels={labels}
					format={tooltipFormat ?? format}
				/>
			)}
		</div>
	);
}
