import { scaleLinear, scaleTime } from "d3-scale";
import { line } from "d3-shape";
import { useEffect, useRef, useState } from "react";
import { MARGIN, useElementWidth } from "./shared";

export interface UsagePoint {
	at: number;
	value: number;
}

export interface UsageLineProps {
	/** Oldest first. A new window (reset) starts a new line segment. */
	segments: UsagePoint[][];
	color: string;
	from: number;
	to: number;
	ariaLabel: string;
	height?: number;
}

const Y_TICKS = [0, 25, 50, 75, 100];
const X_TICK_PX = 110;

function tickLabel(t: number, rangeMs: number): string {
	return rangeMs > 2 * 86_400_000
		? new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" })
		: new Date(t).toLocaleString(undefined, {
				weekday: "short",
				hour: "2-digit",
				minute: "2-digit",
			});
}

function nearest(segments: UsagePoint[][], t: number): UsagePoint | null {
	let best: UsagePoint | null = null;
	for (const seg of segments) {
		for (const p of seg) if (!best || Math.abs(p.at - t) < Math.abs(best.at - t)) best = p;
	}
	return best;
}

function Tip({ point, x, y }: { point: UsagePoint; x: number; y: number }) {
	return (
		<div
			className="pointer-events-none absolute z-10 rounded-md border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-lg"
			style={{ left: x + 10, top: Math.max(0, y - 30) }}
		>
			<span className="font-medium tabular-nums">{Math.round(point.value)}% used</span>
			<span className="ml-2 text-muted-foreground">
				{new Date(point.at).toLocaleString(undefined, {
					month: "short",
					day: "numeric",
					hour: "2-digit",
					minute: "2-digit",
				})}
			</span>
		</div>
	);
}

function useScales(width: number, height: number, from: number, to: number) {
	const plotW = Math.max(0, width - MARGIN.left - MARGIN.right);
	const plotH = height - MARGIN.top - MARGIN.bottom;
	const x = scaleTime().domain([from, to]).range([0, plotW]);
	const y = scaleLinear().domain([0, 100]).range([plotH, 0]);
	const xTicks = x.ticks(Math.max(2, Math.floor(plotW / X_TICK_PX))).map((d) => d.getTime());
	return { plotW, plotH, x, y, xTicks };
}

/** New design: SVG, one path per window, crosshair tooltip. */
export function SvgUsageLine({
	segments,
	color,
	from,
	to,
	ariaLabel,
	height = 180,
}: UsageLineProps) {
	const [ref, width] = useElementWidth<HTMLDivElement>();
	const { plotW, plotH, x, y, xTicks } = useScales(width, height, from, to);
	const [hover, setHover] = useState<UsagePoint | null>(null);
	const path = line<UsagePoint>()
		.x((p) => x(p.at))
		.y((p) => y(p.value));
	return (
		<div ref={ref} className="relative w-full">
			<svg width={width} height={height} role="img" aria-label={ariaLabel}>
				<g transform={`translate(${MARGIN.left},${MARGIN.top})`}>
					{Y_TICKS.map((t) => (
						<g key={t}>
							<line
								x1={0}
								x2={plotW}
								y1={y(t)}
								y2={y(t)}
								className="stroke-border"
								strokeOpacity={t === 0 ? 1 : 0.6}
							/>
							<text
								x={-8}
								y={y(t)}
								dy="0.32em"
								textAnchor="end"
								className="fill-muted-foreground text-[10.5px] tabular-nums"
							>
								{t}%
							</text>
						</g>
					))}
					{xTicks.map((t) => (
						<text
							key={t}
							x={x(t)}
							y={plotH + 16}
							textAnchor="middle"
							className="fill-muted-foreground text-[10.5px]"
						>
							{tickLabel(t, to - from)}
						</text>
					))}
					{segments.map((seg) => (
						<g key={seg[0]?.at ?? 0}>
							<path
								d={path(seg) ?? ""}
								fill="none"
								stroke={color}
								strokeWidth={2}
								strokeLinejoin="round"
							/>
							{seg.length === 1 && seg[0] && (
								<circle cx={x(seg[0].at)} cy={y(seg[0].value)} r={4} fill={color} />
							)}
						</g>
					))}
					{hover && (
						<>
							<line
								x1={x(hover.at)}
								x2={x(hover.at)}
								y1={0}
								y2={plotH}
								className="stroke-muted-foreground"
								strokeDasharray="3 3"
							/>
							<circle
								cx={x(hover.at)}
								cy={y(hover.value)}
								r={4}
								fill={color}
								className="stroke-background"
								strokeWidth={2}
							/>
						</>
					)}
					<rect
						width={plotW}
						height={plotH}
						fill="transparent"
						onMouseMove={(e) => {
							const r = e.currentTarget.getBoundingClientRect();
							setHover(nearest(segments, x.invert(e.clientX - r.left).getTime()));
						}}
						onMouseLeave={() => setHover(null)}
					/>
				</g>
			</svg>
			{hover && <Tip point={hover} x={MARGIN.left + x(hover.at)} y={MARGIN.top + y(hover.value)} />}
		</div>
	);
}

function cssVar(name: string, fallback: string): string {
	return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

/** July design: the same chart drawn on canvas at device pixel ratio. */
export function CanvasUsageLine({
	segments,
	color,
	from,
	to,
	ariaLabel,
	height = 180,
}: UsageLineProps) {
	const [ref, width] = useElementWidth<HTMLDivElement>();
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const { plotW, plotH, x, y, xTicks } = useScales(width, height, from, to);
	const [hover, setHover] = useState<UsagePoint | null>(null);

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
		const muted = cssVar("--muted-foreground", "#999");
		const border = cssVar("--border", "#444");
		ctx.font = "11px ui-sans-serif, system-ui, sans-serif";
		for (const t of Y_TICKS) {
			ctx.strokeStyle = border;
			ctx.globalAlpha = t === 0 ? 1 : 0.4;
			ctx.beginPath();
			ctx.moveTo(0, Math.round(y(t)) + 0.5);
			ctx.lineTo(plotW, Math.round(y(t)) + 0.5);
			ctx.stroke();
			ctx.globalAlpha = 1;
			ctx.fillStyle = muted;
			ctx.textAlign = "right";
			ctx.textBaseline = "middle";
			ctx.fillText(`${t}%`, -8, y(t));
		}
		ctx.textAlign = "center";
		ctx.textBaseline = "alphabetic";
		for (const t of xTicks) ctx.fillText(tickLabel(t, to - from), x(t), plotH + 16);
		ctx.strokeStyle = color;
		ctx.fillStyle = color;
		ctx.lineWidth = 2;
		ctx.lineJoin = "round";
		for (const seg of segments) {
			ctx.beginPath();
			seg.forEach((p, i) =>
				i === 0 ? ctx.moveTo(x(p.at), y(p.value)) : ctx.lineTo(x(p.at), y(p.value)),
			);
			ctx.stroke();
			if (seg.length === 1 && seg[0]) {
				ctx.beginPath();
				ctx.arc(x(seg[0].at), y(seg[0].value), 4, 0, Math.PI * 2);
				ctx.fill();
			}
		}
		if (hover) {
			ctx.strokeStyle = muted;
			ctx.lineWidth = 1;
			ctx.setLineDash([3, 3]);
			ctx.beginPath();
			ctx.moveTo(x(hover.at), 0);
			ctx.lineTo(x(hover.at), plotH);
			ctx.stroke();
			ctx.setLineDash([]);
			ctx.beginPath();
			ctx.arc(x(hover.at), y(hover.value), 4, 0, Math.PI * 2);
			ctx.fill();
		}
	});

	return (
		<div ref={ref} className="relative w-full">
			<canvas
				ref={canvasRef}
				style={{ width, height }}
				role="img"
				aria-label={ariaLabel}
				onMouseMove={(e) => {
					const r = e.currentTarget.getBoundingClientRect();
					setHover(nearest(segments, x.invert(e.clientX - r.left - MARGIN.left).getTime()));
				}}
				onMouseLeave={() => setHover(null)}
			/>
			{hover && <Tip point={hover} x={MARGIN.left + x(hover.at)} y={MARGIN.top + y(hover.value)} />}
		</div>
	);
}
