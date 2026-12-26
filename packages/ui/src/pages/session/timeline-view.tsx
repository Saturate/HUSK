import type { SessionEvent } from "@husk/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { useElementWidth } from "../../components/charts/shared";
import { IDLE_GAP_MS } from "../../lib/conversation";
import { formatCost, formatTokens } from "../../lib/format";
import { formatElapsed } from "../../lib/sessions";
import {
	type Bar,
	LANES,
	type Lane,
	type RangeSummary,
	type TimelineModel,
	compressedAxis,
	summarizeRange,
	timelineModel,
} from "../../lib/timeline";
import { TOOL_CATEGORY_COLORS } from "../../lib/tool-category";
import { cn } from "../../lib/utils";
import { STATUS, seriesColors, useColorMode } from "../../lib/viz/palette";

const LANE_LABELS: Record<Lane, string> = {
	you: "You",
	model: "Model",
	read: "Read",
	write: "Write",
	exec: "Exec",
	other: "Other tools",
	subagents: "Subagents",
};
const LANE_H = 24;
const STRIP_H = 96;
const LABEL_W = 84;
const AXIS_H = 22;
const GAP_W_PX = 28;
const MAX_GAP_SHARE = 0.3;
const MIN_LABELLED_GAP_PX = 14;
const DAY_MS = 86_400_000;
const MIN_BAR_PX = 2;
const ZOOMS = [1, 2, 4, 8, 16];
const DRAG_THRESHOLD_PX = 4;

interface Range {
	from: number;
	to: number;
}

function themeColor(name: string, fallback: string): string {
	const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
	return v || fallback;
}

function dayClock(t: number): string {
	return new Date(t).toLocaleString(undefined, {
		weekday: "short",
		hour: "2-digit",
		minute: "2-digit",
	});
}

function clock(t: number): string {
	return new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

interface PlacedBar {
	bar: Bar;
	x0: number;
	x1: number;
}

interface Hit {
	bar: Bar;
	x: number;
	y: number;
}

export function TimelineView({ events }: { events: SessionEvent[] }) {
	const mode = useColorMode();
	const [frameRef, frameW] = useElementWidth<HTMLDivElement>();
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const [zoom, setZoom] = useState(1);
	const [scrollX, setScrollX] = useState(0);
	const [hover, setHover] = useState<Hit | null>(null);
	const [measure, setMeasure] = useState<Range | null>(null);
	const drag = useRef<{ x: number; moved: boolean } | null>(null);
	const [, setParams] = useSearchParams();

	function openInChat(bar: Bar) {
		setParams((prev) => {
			const next = new URLSearchParams(prev);
			next.delete("view");
			next.set("span", bar.event.span_id);
			return next;
		});
	}

	const model = useMemo(() => timelineModel(events), [events]);
	const plotW = Math.max(200, (frameW - LABEL_W) * zoom);
	const width = plotW + LABEL_W;
	const lanesH = LANES.length * LANE_H;
	const height = AXIS_H + lanesH + 12 + STRIP_H * 2 + 16;

	const layout = useMemo(() => {
		const intervals: [number, number][] = [
			...model.bars.map((b): [number, number] => [b.start, b.end]),
			...model.markers.map((m): [number, number] => [m.at, m.at]),
		];
		const probe = compressedAxis(intervals, { gapThresholdMs: IDLE_GAP_MS, gapWidthMs: 0 });
		const activeMs = Math.max(1, probe.total);
		const gapPxWanted = Math.min(
			GAP_W_PX,
			(plotW * MAX_GAP_SHARE) / Math.max(1, probe.breaks.length),
		);
		const gapMs = (gapPxWanted / Math.max(1, plotW - probe.breaks.length * gapPxWanted)) * activeMs;
		const axis = compressedAxis(intervals, { gapThresholdMs: IDLE_GAP_MS, gapWidthMs: gapMs });
		const scale = plotW / Math.max(1, axis.total);
		const px = (t: number) => LABEL_W + axis.toX(t) * scale;
		const byLane = new Map<Lane, PlacedBar[]>(LANES.map((l) => [l, []]));
		for (const bar of [...model.bars].sort((a, b) => a.start - b.start)) {
			const x0 = px(bar.start);
			byLane.get(bar.lane)?.push({ bar, x0, x1: Math.max(x0 + MIN_BAR_PX, px(bar.end)) });
		}
		return { axis, scale, px, byLane, gapPx: gapMs * scale };
	}, [model, plotW]);

	const colors = useMemo(() => {
		const c = seriesColors(["you", "subagents", "tools", "cost", "context", "x", "model"], mode);
		return {
			you: c.you ?? "#3987e5",
			model: c.model ?? "#9085e9",
			...TOOL_CATEGORY_COLORS[mode],
			subagents: c.subagents ?? "#d95926",
			cost: c.cost ?? "#c98500",
			context: c.context ?? "#d55181",
		};
	}, [mode]);

	useEffect(() => {
		const canvas = canvasRef.current;
		const ctx = canvas?.getContext("2d");
		if (!canvas || !ctx || frameW === 0) return;
		const dpr = window.devicePixelRatio || 1;
		canvas.width = frameW * dpr;
		canvas.height = height * dpr;
		ctx.setTransform(dpr, 0, 0, dpr, -scrollX * dpr, 0);
		const visible = (x0: number, x1: number) => x1 >= scrollX && x0 <= scrollX + frameW;
		const muted = themeColor("--muted-foreground", "#a0a0a0");
		const border = themeColor("--border", "#444");
		const { px, axis, byLane } = layout;
		ctx.font = "11px ui-sans-serif, system-ui, sans-serif";

		const tickEvery = 140;
		const multiDay = axis.fromX(axis.total) - axis.origin > DAY_MS;
		ctx.fillStyle = muted;
		ctx.textAlign = "center";
		ctx.textBaseline = "middle";
		for (let x = LABEL_W + 40; x < width - 20; x += tickEvery) {
			if (!visible(x - tickEvery, x + tickEvery)) continue;
			const t = axis.fromX((x - LABEL_W) / layout.scale);
			ctx.fillText(multiDay ? dayClock(t) : clock(t), x, AXIS_H / 2);
		}

		LANES.forEach((lane, i) => {
			const y = AXIS_H + i * LANE_H;
			ctx.fillStyle = muted;
			ctx.textAlign = "left";
			ctx.fillText(LANE_LABELS[lane], 4, y + LANE_H / 2);
			ctx.strokeStyle = border;
			ctx.globalAlpha = 0.5;
			ctx.beginPath();
			ctx.moveTo(LABEL_W, y + LANE_H + 0.5);
			ctx.lineTo(width, y + LANE_H + 0.5);
			ctx.stroke();
			ctx.globalAlpha = 1;
			for (const { bar: b, x0, x1 } of byLane.get(lane) ?? []) {
				if (!visible(x0, x1)) continue;
				const error = b.event.status === "error";
				ctx.fillStyle = error ? STATUS.critical : colors[lane];
				ctx.globalAlpha = hover && hover.bar !== b ? 0.55 : b.estimated ? 0.75 : 1;
				ctx.fillRect(x0, y + 5, x1 - x0, LANE_H - 10);
			}
			ctx.globalAlpha = 1;
		});

		const lanesBottom = AXIS_H + lanesH;
		if (measure) {
			const x0 = px(Math.min(measure.from, measure.to));
			const x1 = px(Math.max(measure.from, measure.to));
			const accent = themeColor("--primary", "#3d9bff");
			ctx.fillStyle = accent;
			ctx.globalAlpha = 0.12;
			ctx.fillRect(x0, AXIS_H, x1 - x0, height - AXIS_H);
			ctx.globalAlpha = 1;
			ctx.strokeStyle = accent;
			for (const x of [x0, x1]) {
				ctx.beginPath();
				ctx.moveTo(Math.round(x) + 0.5, AXIS_H);
				ctx.lineTo(Math.round(x) + 0.5, height);
				ctx.stroke();
			}
		}
		for (const br of axis.breaks) {
			const x = LABEL_W + br.x * layout.scale;
			const w = layout.gapPx;
			ctx.fillStyle = border;
			ctx.globalAlpha = 0.25;
			ctx.fillRect(x, AXIS_H, w, height - AXIS_H);
			ctx.globalAlpha = 1;
			if (w < MIN_LABELLED_GAP_PX) continue;
			ctx.fillStyle = muted;
			ctx.save();
			ctx.translate(x + w / 2, lanesBottom - 4);
			ctx.rotate(-Math.PI / 2);
			ctx.textAlign = "left";
			ctx.fillText(`idle ${formatElapsed(br.ms)}`, 0, 0);
			ctx.restore();
		}

		for (const m of model.markers) {
			const x = Math.round(px(m.at)) + 0.5;
			ctx.strokeStyle = muted;
			ctx.setLineDash([3, 3]);
			ctx.beginPath();
			ctx.moveTo(x, AXIS_H);
			ctx.lineTo(x, height - 8);
			ctx.stroke();
			ctx.setLineDash([]);
		}

		function strip(
			g: CanvasRenderingContext2D,
			top: number,
			label: string,
			points: { at: number; value: number }[],
			color: string,
			format: (v: number) => string,
			step: boolean,
		) {
			g.fillStyle = muted;
			g.textAlign = "left";
			g.fillText(label, 4, top + 10);
			const max = points.reduce((m, p) => Math.max(m, p.value), 0);
			if (max === 0) return;
			g.fillText(format(max), 4, top + 24);
			const y = (v: number) => top + STRIP_H - 4 - (v / max) * (STRIP_H - 12);
			g.strokeStyle = color;
			g.lineWidth = 2;
			g.beginPath();
			points.forEach((p, i) => {
				const x = px(p.at);
				if (i === 0) g.moveTo(x, y(p.value));
				else {
					if (step) g.lineTo(x, y(points[i - 1]?.value ?? 0));
					g.lineTo(x, y(p.value));
				}
			});
			g.stroke();
			g.lineWidth = 1;
			g.strokeStyle = border;
			g.globalAlpha = 0.5;
			g.beginPath();
			g.moveTo(LABEL_W, top + STRIP_H - 3.5);
			g.lineTo(width, top + STRIP_H - 3.5);
			g.stroke();
			g.globalAlpha = 1;
		}
		const stripsTop = lanesBottom + 12;
		strip(ctx, stripsTop, "Cost", model.cost, colors.cost, formatCost, false);
		strip(
			ctx,
			stripsTop + STRIP_H + 8,
			"Context",
			model.context,
			colors.context,
			formatTokens,
			true,
		);
	}, [layout, model, width, height, frameW, colors, hover, lanesH, measure, scrollX]);

	function contentX(e: React.MouseEvent<HTMLCanvasElement>): number {
		return e.clientX - e.currentTarget.getBoundingClientRect().left + scrollX;
	}

	function timeAt(e: React.PointerEvent<HTMLCanvasElement>): number {
		const x = contentX(e);
		const ax = Math.min(layout.axis.total, Math.max(0, (x - LABEL_W) / layout.scale));
		return layout.axis.fromX(ax);
	}

	const summary = useMemo(
		() => (measure ? summarizeRange(model, measure.from, measure.to) : null),
		[model, measure],
	);

	function hitTest(e: React.MouseEvent<HTMLCanvasElement>): Hit | null {
		const rect = e.currentTarget.getBoundingClientRect();
		const x = contentX(e);
		const y = e.clientY - rect.top;
		const laneIndex = Math.floor((y - AXIS_H) / LANE_H);
		const lane = LANES[laneIndex];
		if (!lane || x < LABEL_W) return null;
		const bars = layout.byLane.get(lane) ?? [];
		let best: Bar | null = null;
		let bestDist = 4;
		for (const { bar, x0, x1 } of bars) {
			const d = x < x0 ? x0 - x : x > x1 ? x - x1 : 0;
			if (d < bestDist) {
				best = bar;
				bestDist = d;
				if (d === 0) break;
			}
		}
		return best ? { bar: best, x, y } : null;
	}

	const ordered = useMemo(() => [...model.bars].sort((a, b) => a.start - b.start), [model]);

	function hitFor(bar: Bar): Hit {
		const lane = LANES.indexOf(bar.lane);
		return { bar, x: layout.px(bar.start), y: AXIS_H + lane * LANE_H + LANE_H / 2 };
	}

	function onKey(e: React.KeyboardEvent<HTMLCanvasElement>) {
		if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
			e.preventDefault();
			const at = hover ? ordered.indexOf(hover.bar) : -1;
			const next = ordered[e.key === "ArrowRight" ? at + 1 : Math.max(0, at - 1)];
			if (next) setHover(hitFor(next));
		} else if (e.key === "Enter" && hover) {
			openInChat(hover.bar);
		} else if (e.key === "Escape") {
			if (measure) setMeasure(null);
			else setHover(null);
		}
	}

	return (
		<div>
			<div className="mb-2 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
				<fieldset className="flex rounded-md border p-0.5">
					<legend className="sr-only">Zoom</legend>
					{ZOOMS.map((z) => (
						<button
							key={z}
							type="button"
							aria-pressed={zoom === z}
							onClick={() => setZoom(z)}
							className={cn(
								"rounded px-2 py-0.5",
								zoom === z ? "bg-accent text-accent-foreground" : "hover:text-foreground",
							)}
						>
							{z}×
						</button>
					))}
				</fieldset>
				<span>
					Drag across the chart to measure a stretch. Idle stretches over{" "}
					{formatElapsed(IDLE_GAP_MS)} are folded; faded bars end at the next event.
				</span>
			</div>
			{measure && summary && !hover ? (
				<MeasureStrip range={measure} summary={summary} onClear={() => setMeasure(null)} />
			) : (
				<HoverStrip hit={hover} model={model} breaks={layout.axis.breaks.length} />
			)}
			<div
				ref={frameRef}
				onScroll={(e) => setScrollX(e.currentTarget.scrollLeft)}
				className="relative overflow-x-auto rounded-b-lg border border-t-0"
			>
				<div style={{ width }}>
					<canvas
						ref={canvasRef}
						style={{ width: frameW, height }}
						role="img"
						aria-label={`Session timeline: ${model.bars.length} spans across You, Model, Read, Write, Exec, Other tools and Subagents, with cost and context strips. Arrow keys step through spans, Enter opens one in Chat.`}
						onPointerDown={(e) => {
							const x = contentX(e);
							if (x < LABEL_W) return;
							e.currentTarget.setPointerCapture(e.pointerId);
							drag.current = { x, moved: false };
						}}
						onPointerMove={(e) => {
							const d = drag.current;
							const x = contentX(e);
							if (d && (d.moved || Math.abs(x - d.x) > DRAG_THRESHOLD_PX)) {
								const from = layout.axis.fromX(
									Math.min(layout.axis.total, Math.max(0, (d.x - LABEL_W) / layout.scale)),
								);
								d.moved = true;
								setHover(null);
								setMeasure({ from, to: timeAt(e) });
								return;
							}
							setHover(hitTest(e));
						}}
						onPointerUp={(e) => {
							const d = drag.current;
							drag.current = null;
							if (d?.moved) return;
							const bar = hitTest(e)?.bar;
							if (bar) openInChat(bar);
							else setMeasure(null);
						}}
						onPointerLeave={() => setHover(null)}
						onKeyDown={onKey}
						tabIndex={0}
						className="sticky left-0 block cursor-crosshair touch-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
					/>
				</div>
			</div>
		</div>
	);
}

function MeasureStrip({
	range,
	summary: s,
	onClear,
}: { range: Range; summary: RangeSummary; onClear: () => void }) {
	const lo = Math.min(range.from, range.to);
	const hi = Math.max(range.from, range.to);
	const sameDay = new Date(lo).toDateString() === new Date(hi).toDateString();
	const fmt = (t: number) =>
		new Date(t).toLocaleString(undefined, {
			weekday: sameDay ? undefined : "short",
			hour: "2-digit",
			minute: "2-digit",
		});
	const parts = [
		`${s.prompts} ${s.prompts === 1 ? "prompt" : "prompts"}`,
		`${s.turns} turns`,
		`${s.tools} tool calls`,
		s.subagents > 0 ? `${s.subagents} subagents` : null,
	].filter((p): p is string => p !== null);
	return (
		<div className="flex h-14 items-center gap-3 rounded-t-lg border bg-card px-3">
			<span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-primary">
				Measure
			</span>
			<div className="min-w-0 flex-1">
				<div className="truncate text-sm font-medium">
					{parts.join(" · ")}
					{s.failed > 0 && <span style={{ color: STATUS.critical }}> · {s.failed} failed</span>}
				</div>
				<div className="truncate text-xs text-muted-foreground">
					{fmt(lo)} to {fmt(hi)} · Esc or click empty space to clear
				</div>
			</div>
			<div className="shrink-0 text-right">
				<div className="font-mono text-xl font-medium tabular-nums leading-tight">
					{formatCost(s.costUsd)}
				</div>
				<div className="text-[11px] text-muted-foreground">{formatElapsed(hi - lo)} wall clock</div>
			</div>
			<button
				type="button"
				onClick={onClear}
				className="shrink-0 rounded border px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground"
			>
				Clear
			</button>
		</div>
	);
}

function HoverStrip({
	hit,
	model,
	breaks,
}: { hit: Hit | null; model: TimelineModel; breaks: number }) {
	if (!hit) {
		const turns = model.bars.filter((b) => b.lane === "model").length;
		const tools = model.bars.filter(
			(b) => b.lane !== "model" && b.lane !== "you" && b.lane !== "subagents",
		).length;
		return (
			<div className="flex h-14 items-center gap-3 rounded-t-lg border bg-card px-3">
				<span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
					Session
				</span>
				<div className="min-w-0 flex-1">
					<div className="truncate text-sm font-medium">
						{turns} turns · {tools} tool calls
						{breaks > 0 ? ` · ${breaks} idle ${breaks === 1 ? "break" : "breaks"} folded` : ""}
					</div>
					<div className="truncate text-xs text-muted-foreground">
						Hover a bar to inspect it, click to open it in Chat. Arrow keys step through spans.
					</div>
				</div>
			</div>
		);
	}
	const { bar } = hit;
	const e = bar.event;
	const dur = bar.end - bar.start;
	const tokens = (e.input_tokens ?? 0) + (e.cache_read_tokens ?? 0) + (e.cache_create_tokens ?? 0);
	const detail = e.input_preview ?? e.text;
	return (
		<div className="flex h-14 items-center gap-3 rounded-t-lg border bg-card px-3">
			<span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-primary">
				{LANE_LABELS[bar.lane]}
			</span>
			<div className="min-w-0 flex-1">
				<div className="truncate text-sm font-medium">
					{e.tool_name ?? e.name}
					{e.status === "error" && <span style={{ color: STATUS.critical }}> · failed</span>}
					{detail && (
						<span className="ml-2 font-mono text-xs font-normal text-muted-foreground">
							{detail}
						</span>
					)}
				</div>
				<div className="truncate text-xs text-muted-foreground">
					{dur > 0 ? `${bar.estimated ? "~" : ""}${formatElapsed(dur)}` : "instant"}
					{e.cost_usd ? ` · ${formatCost(e.cost_usd)}` : ""}
					{tokens > 0 ? ` · ${formatTokens(tokens)} context` : ""}
				</div>
			</div>
			<div className="shrink-0 text-right">
				<div className="font-mono text-xl font-medium tabular-nums leading-tight">
					{new Date(bar.start).toLocaleTimeString(undefined, {
						hour: "2-digit",
						minute: "2-digit",
						second: "2-digit",
					})}
				</div>
				<div className="text-[11px] text-muted-foreground">
					{new Date(bar.start).toLocaleDateString(undefined, {
						weekday: "short",
						month: "short",
						day: "numeric",
					})}
				</div>
			</div>
		</div>
	);
}
