import { scaleBand, scaleLinear } from "d3-scale";
import { useEffect, useRef, useState } from "react";
import {
	BAR_RADIUS,
	DayTooltip,
	MARGIN,
	SEGMENT_GAP,
	type StackedBarsProps,
	type TooltipState,
	labelStep,
	shortDate,
	useElementWidth,
} from "./shared";

/** Theme colours read from CSS variables, so canvas text and grid follow the theme. */
function themeColor(name: string, fallback: string): string {
	const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
	return value || fallback;
}

/**
 * The July design's canvas rendering: drawn at device pixel ratio, redrawn
 * only when data, size or hover change.
 */
export function CanvasStackedBars({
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
	const canvasRef = useRef<HTMLCanvasElement>(null);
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

	useEffect(() => {
		const canvas = canvasRef.current;
		const ctx = canvas?.getContext("2d");
		if (!canvas || !ctx || width === 0) return;
		const dpr = window.devicePixelRatio || 1;
		canvas.width = width * dpr;
		canvas.height = height * dpr;
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.clearRect(0, 0, width, height);
		ctx.translate(MARGIN.left, MARGIN.top);

		const muted = themeColor("--muted-foreground", "#a0a0a0");
		const border = themeColor("--border", "#555");
		ctx.font = "11px ui-sans-serif, system-ui, sans-serif";

		for (const t of y.ticks(4)) {
			ctx.globalAlpha = t === 0 ? 1 : 0.4;
			ctx.strokeStyle = border;
			ctx.beginPath();
			ctx.moveTo(0, Math.round(y(t)) + 0.5);
			ctx.lineTo(plotW, Math.round(y(t)) + 0.5);
			ctx.stroke();
			ctx.globalAlpha = 1;
			ctx.fillStyle = muted;
			ctx.textAlign = "right";
			ctx.textBaseline = "middle";
			ctx.fillText(format(t), -8, y(t));
		}

		const step = labelStep(data.length, plotW);
		data.forEach((d, i) => {
			const bx = x(d.date) ?? 0;
			const bw = x.bandwidth();
			ctx.globalAlpha = hover !== null && hover.point.date !== d.date ? 0.45 : 1;
			let top = plotH;
			const visible = keys.filter((k) => (d.values[k] ?? 0) > 0);
			visible.forEach((k, j) => {
				const h = plotH - y(d.values[k] ?? 0);
				top -= h;
				const isTop = j === visible.length - 1;
				ctx.fillStyle = colors[k] ?? "#888";
				ctx.beginPath();
				if (isTop) {
					ctx.roundRect(bx, top, bw, Math.max(0, h), [
						Math.min(BAR_RADIUS, h),
						Math.min(BAR_RADIUS, h),
						0,
						0,
					]);
				} else {
					ctx.rect(bx, top + SEGMENT_GAP, bw, Math.max(0, h - SEGMENT_GAP));
				}
				ctx.fill();
			});
			ctx.globalAlpha = 1;
			if (i % step === 0) {
				ctx.fillStyle = muted;
				ctx.textAlign = "center";
				ctx.textBaseline = "alphabetic";
				ctx.fillText(shortDate(d.date), bx + bw / 2, plotH + 16);
			}
		});
	}, [data, keys, colors, format, width, height, hover, plotW, plotH, x, y]);

	function onMove(e: React.MouseEvent<HTMLCanvasElement>) {
		const rect = e.currentTarget.getBoundingClientRect();
		const px = e.clientX - rect.left - MARGIN.left;
		const index = Math.floor((px - x.step() * x.paddingOuter()) / x.step());
		const point = data[index];
		if (!point || px < 0 || px > plotW) {
			setHover(null);
			return;
		}
		const bx = x(point.date) ?? 0;
		setHover({ x: MARGIN.left + bx + x.bandwidth() / 2, y: MARGIN.top + y(point.total), point });
	}

	return (
		<div ref={ref} className="relative w-full">
			<canvas
				ref={canvasRef}
				style={{ width, height }}
				role="img"
				aria-label={ariaLabel}
				onMouseMove={onMove}
				onMouseLeave={() => setHover(null)}
			/>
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
