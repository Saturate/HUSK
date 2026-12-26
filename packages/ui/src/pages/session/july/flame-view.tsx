import type { SessionEvent } from "@husk/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import { useElementWidth } from "../../../components/charts/shared";
import { type FlameBar, flameLayout, spanTimes } from "../../../lib/span-layout";
import {
	fitAxis,
	fitText,
	prepareCanvas,
	spanLabel,
	themeColor,
	tickLabel,
	useKindColors,
} from "./canvas-kit";
import { SpanPanel, SpanTooltip } from "./span-popover";

const MINIMAP_H = 52;
const AXIS_H = 20;
const MAX_MAIN_H = 560;
const MIN_ROW_H = 6;
const MAX_ROW_H = 18;
const MIN_WINDOW_MS = 2000;
const ZOOM_STEP = 1.25;
const DRAG_THRESHOLD_PX = 3;

interface Window {
	from: number;
	to: number;
}

/** Compact Gantt by tree depth, with a minimap of the whole session to pick the zoomed window. */
export function FlameView({ traceId, events }: { traceId: string; events: SessionEvent[] }) {
	const colorOf = useKindColors();
	const [frameRef, width] = useElementWidth<HTMLDivElement>();
	const miniRef = useRef<HTMLCanvasElement>(null);
	const mainRef = useRef<HTMLCanvasElement>(null);
	const times = useMemo(() => spanTimes(events), [events]);
	const layout = useMemo(() => flameLayout(events, times), [events, times]);
	const { axis, scale } = useMemo(
		() => fitAxis([...times.values()], Math.max(100, width)),
		[times, width],
	);
	const total = axis.total;
	const [view, setView] = useState<Window>({ from: 0, to: 1 });
	const [hover, setHover] = useState<{ bar: FlameBar; x: number; y: number } | null>(null);
	const [selected, setSelected] = useState<FlameBar | null>(null);
	const drag = useRef<{
		kind: "pan" | "brush";
		startX: number;
		startView: Window;
		moved: boolean;
	} | null>(null);

	const shownTotal = useRef(1);
	useEffect(() => {
		const was = shownTotal.current;
		const now = Math.max(1, total);
		shownTotal.current = now;
		setView((v) => ((v.from === 0 && v.to >= was) || v.to > now ? { from: 0, to: now } : v));
	}, [total]);

	const rowH = Math.max(MIN_ROW_H, Math.min(MAX_ROW_H, MAX_MAIN_H / Math.max(1, layout.rowCount)));
	const mainH = Math.min(MAX_MAIN_H, layout.rowCount * rowH) + AXIS_H;
	const span = Math.max(1, view.to - view.from);
	const toMainX = (t: number) => ((axis.toX(t) - view.from) / span) * width;

	const barX = useMemo(() => {
		const xs = new Float64Array(layout.bars.length * 2);
		layout.bars.forEach((b, i) => {
			xs[i * 2] = axis.toX(b.time.start);
			xs[i * 2 + 1] = axis.toX(b.time.end);
		});
		return xs;
	}, [layout, axis]);
	const barColor = useMemo(() => layout.bars.map((b) => colorOf(b.event)), [layout, colorOf]);

	const miniBars = useMemo(() => {
		const canvas = document.createElement("canvas");
		const ctx = prepareCanvas(canvas, width, MINIMAP_H);
		if (!ctx) return null;
		const miniRow = (MINIMAP_H - 4) / Math.max(1, layout.rowCount);
		layout.bars.forEach((b, i) => {
			const x0 = (barX[i * 2] ?? 0) * scale;
			const w = Math.max(1, (barX[i * 2 + 1] ?? 0) * scale - x0);
			ctx.fillStyle = barColor[i] ?? "";
			ctx.fillRect(x0, 2 + b.row * miniRow, w, Math.max(1, miniRow - 0.5));
		});
		return canvas;
	}, [layout, barX, barColor, scale, width]);

	useEffect(() => {
		const ctx = prepareCanvas(miniRef.current, width, MINIMAP_H);
		if (!ctx) return;
		const border = themeColor("--border", "#444");
		const fg = themeColor("--foreground", "#eee");
		if (miniBars) ctx.drawImage(miniBars, 0, 0, width, MINIMAP_H);
		const wx0 = view.from * scale;
		const wx1 = view.to * scale;
		ctx.fillStyle = border;
		ctx.globalAlpha = 0.55;
		ctx.fillRect(0, 0, wx0, MINIMAP_H);
		ctx.fillRect(wx1, 0, width - wx1, MINIMAP_H);
		ctx.globalAlpha = 1;
		ctx.strokeStyle = fg;
		ctx.strokeRect(wx0 + 0.5, 0.5, Math.max(2, wx1 - wx0) - 1, MINIMAP_H - 1);
	}, [miniBars, scale, width, view]);

	useEffect(() => {
		const ctx = prepareCanvas(mainRef.current, width, mainH);
		if (!ctx) return;
		const muted = themeColor("--muted-foreground", "#999");
		const bg = themeColor("--background", "#111");
		ctx.textBaseline = "middle";
		ctx.fillStyle = muted;
		ctx.textAlign = "center";
		for (let x = 60; x < width - 40; x += 140) {
			ctx.fillText(
				tickLabel(
					axis.fromX(view.from + (x / width) * span),
					axis.fromX(view.to) - axis.fromX(view.from),
				),
				x,
				AXIS_H / 2,
			);
		}
		ctx.textAlign = "left";
		const k = width / span;
		layout.bars.forEach((b, i) => {
			const x0 = ((barX[i * 2] ?? 0) - view.from) * k;
			const x1 = ((barX[i * 2 + 1] ?? 0) - view.from) * k;
			if (x1 < 0 || x0 > width) return;
			const y = AXIS_H + b.row * rowH;
			const w = Math.max(1, x1 - x0);
			ctx.fillStyle = barColor[i] ?? "";
			ctx.globalAlpha = hover && hover.bar !== b ? 0.7 : b.time.estimated ? 0.8 : 1;
			ctx.fillRect(x0, y + 0.5, w, rowH - 1);
			ctx.globalAlpha = 1;
			if (w > 40 && rowH >= 12) {
				const left = Math.max(x0, 0) + 3;
				ctx.fillStyle = bg;
				ctx.fillText(
					fitText(ctx, spanLabel(b.event), Math.min(x1, width) - left - 3),
					left,
					y + rowH / 2,
				);
			}
		});
	});

	function barAt(x: number, y: number): FlameBar | null {
		const row = Math.floor((y - AXIS_H) / rowH);
		let best: FlameBar | null = null;
		let bestDist = 3;
		for (const b of layout.bars) {
			if (b.row !== row) continue;
			const x0 = toMainX(b.time.start);
			const x1 = Math.max(x0 + 1, toMainX(b.time.end));
			const d = x < x0 ? x0 - x : x > x1 ? x - x1 : 0;
			if (d < bestDist) {
				best = b;
				bestDist = d;
			}
		}
		return best;
	}

	function clampView(from: number, to: number): Window {
		const len = Math.min(Math.max(MIN_WINDOW_MS, to - from), Math.max(1, total));
		const start = Math.min(Math.max(0, from), Math.max(0, total - len));
		return { from: start, to: start + len };
	}

	function zoom(factor: number, anchorFrac: number) {
		const anchor = view.from + anchorFrac * span;
		const len = span * factor;
		setView(clampView(anchor - anchorFrac * len, anchor + (1 - anchorFrac) * len));
	}

	useEffect(() => {
		const canvas = mainRef.current;
		if (!canvas) return;
		function onWheel(e: WheelEvent) {
			if (!canvas) return;
			e.preventDefault();
			const frac = (e.clientX - canvas.getBoundingClientRect().left) / Math.max(1, width);
			if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
				const shift = (e.deltaX / width) * span;
				setView((v) => clampView(v.from + shift, v.to + shift));
			} else zoom(e.deltaY > 0 ? ZOOM_STEP : 1 / ZOOM_STEP, frac);
		}
		canvas.addEventListener("wheel", onWheel, { passive: false });
		return () => canvas.removeEventListener("wheel", onWheel);
	});

	function local(e: React.PointerEvent<HTMLCanvasElement>) {
		const r = e.currentTarget.getBoundingClientRect();
		return { x: e.clientX - r.left, y: e.clientY - r.top };
	}

	function onKey(e: React.KeyboardEvent<HTMLCanvasElement>) {
		const pan = span * 0.2;
		if (e.key === "+" || e.key === "=") zoom(1 / ZOOM_STEP, 0.5);
		else if (e.key === "-") zoom(ZOOM_STEP, 0.5);
		else if (e.key === "ArrowLeft") setView((v) => clampView(v.from - pan, v.to - pan));
		else if (e.key === "ArrowRight") setView((v) => clampView(v.from + pan, v.to + pan));
		else if (e.key === "0") setView({ from: 0, to: Math.max(1, total) });
		else return;
		e.preventDefault();
	}

	return (
		<div>
			<div className="mb-2 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
				<button
					type="button"
					onClick={() => setView({ from: 0, to: Math.max(1, total) })}
					className="rounded border px-2 py-0.5 hover:text-foreground"
				>
					Reset zoom
				</button>
				<span>
					Drag on the overview to pick a window. Scroll to zoom, drag to pan (keys: + − ← → 0).
					Taller stacks are parallel work.
				</span>
			</div>
			<div ref={frameRef} className="relative rounded-lg border">
				<canvas
					ref={miniRef}
					style={{ width, height: MINIMAP_H }}
					className="block cursor-col-resize border-b"
					aria-hidden
					onPointerDown={(e) => {
						e.currentTarget.setPointerCapture(e.pointerId);
						drag.current = { kind: "brush", startX: local(e).x, startView: view, moved: false };
					}}
					onPointerMove={(e) => {
						const d = drag.current;
						if (!d || d.kind !== "brush") return;
						const x = local(e).x;
						if (Math.abs(x - d.startX) > DRAG_THRESHOLD_PX) d.moved = true;
						if (d.moved)
							setView(clampView(Math.min(d.startX, x) / scale, Math.max(d.startX, x) / scale));
					}}
					onPointerUp={(e) => {
						const d = drag.current;
						drag.current = null;
						if (!d || d.moved) return;
						const center = local(e).x / scale;
						setView(clampView(center - span / 2, center + span / 2));
					}}
				/>
				<canvas
					ref={mainRef}
					style={{ width, height: mainH }}
					className="block cursor-grab touch-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
					role="img"
					aria-label={`Flamechart of ${layout.bars.length} spans in ${layout.rowCount} rows. Plus and minus zoom, arrows pan, 0 resets.`}
					tabIndex={0}
					onKeyDown={onKey}
					onPointerDown={(e) => {
						e.currentTarget.setPointerCapture(e.pointerId);
						drag.current = { kind: "pan", startX: local(e).x, startView: view, moved: false };
					}}
					onPointerMove={(e) => {
						const p = local(e);
						const d = drag.current;
						if (d && d.kind === "pan") {
							if (Math.abs(p.x - d.startX) > DRAG_THRESHOLD_PX) d.moved = true;
							if (d.moved) {
								const shift = ((d.startX - p.x) / width) * (d.startView.to - d.startView.from);
								setView(clampView(d.startView.from + shift, d.startView.to + shift));
								setHover(null);
								return;
							}
						}
						const bar = barAt(p.x, p.y);
						setHover(bar ? { bar, x: p.x, y: p.y + MINIMAP_H } : null);
					}}
					onPointerUp={(e) => {
						const d = drag.current;
						drag.current = null;
						if (d?.moved) return;
						const p = local(e);
						setSelected(barAt(p.x, p.y));
					}}
					onPointerLeave={() => setHover(null)}
				/>
				{hover && (
					<SpanTooltip event={hover.bar.event} time={hover.bar.time} x={hover.x} y={hover.y} />
				)}
			</div>
			{selected && (
				<SpanPanel
					traceId={traceId}
					event={selected.event}
					time={selected.time}
					onClose={() => setSelected(null)}
				/>
			)}
		</div>
	);
}
