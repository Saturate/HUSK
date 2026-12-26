import type { SessionEvent } from "@husk/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import { useElementWidth } from "../../../components/charts/shared";
import { formatElapsed } from "../../../lib/sessions";
import { type WaterfallRow, spanTimes, subtreeRows, waterfallRows } from "../../../lib/span-layout";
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

const ROW_H = 20;
const VIEW_H = 560;
const AXIS_H = 24;
const LABEL_W = 340;
const INDENT = 12;
const MIN_BAR = 2;

/** Jaeger-style waterfall: one row per span in tree order, bars on a shared time axis. */
export function WaterfallView({ traceId, events }: { traceId: string; events: SessionEvent[] }) {
	const colorOf = useKindColors();
	const [frameRef, frameW] = useElementWidth<HTMLDivElement>();
	const scrollRef = useRef<HTMLDivElement>(null);
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const axisRef = useRef<HTMLCanvasElement>(null);
	const [scrollTop, setScrollTop] = useState(0);
	const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
	const [hover, setHover] = useState<{ row: WaterfallRow; x: number; y: number } | null>(null);
	const [selected, setSelected] = useState<WaterfallRow | null>(null);
	const [cursor, setCursor] = useState(0);

	const times = useMemo(() => spanTimes(events), [events]);
	const [focus, setFocus] = useState<WaterfallRow | null>(null);
	const allRows = useMemo(
		() => waterfallRows(events, times, collapsed),
		[events, times, collapsed],
	);
	const rows = useMemo(
		() => (focus ? subtreeRows(allRows, focus.event.span_id) : allRows),
		[allRows, focus],
	);
	const plotW = Math.max(100, frameW - LABEL_W - 8);
	const { axis, scale } = useMemo(
		() =>
			fitAxis(
				rows.map((r) => r.time),
				plotW,
			),
		[rows, plotW],
	);
	const px = (t: number) => LABEL_W + axis.toX(t) * scale;

	useEffect(() => {
		const ctx = prepareCanvas(axisRef.current, frameW, AXIS_H);
		if (!ctx) return;
		const muted = themeColor("--muted-foreground", "#999");
		ctx.fillStyle = muted;
		ctx.textBaseline = "middle";
		ctx.fillText(`${rows.length} spans`, 8, AXIS_H / 2);
		ctx.textAlign = "center";
		for (let x = LABEL_W + 40; x < frameW - 30; x += 130) {
			ctx.fillText(
				tickLabel(axis.fromX((x - LABEL_W) / scale), axis.fromX(axis.total) - axis.origin),
				x,
				AXIS_H / 2,
			);
		}
	}, [frameW, axis, scale, rows.length]);

	useEffect(() => {
		const ctx = prepareCanvas(canvasRef.current, frameW, VIEW_H);
		if (!ctx) return;
		const muted = themeColor("--muted-foreground", "#999");
		const fg = themeColor("--foreground", "#eee");
		const border = themeColor("--border", "#444");
		const first = Math.floor(scrollTop / ROW_H);
		const last = Math.min(rows.length, first + Math.ceil(VIEW_H / ROW_H) + 1);
		ctx.textBaseline = "middle";

		ctx.fillStyle = border;
		ctx.globalAlpha = 0.25;
		for (const br of axis.breaks) {
			const x = LABEL_W + br.x * scale;
			ctx.fillRect(x, 0, 3, VIEW_H);
		}
		ctx.globalAlpha = 1;

		for (let i = first; i < last; i++) {
			const row = rows[i];
			if (!row) continue;
			const y = i * ROW_H - scrollTop;
			const mid = y + ROW_H / 2;
			const isHover = hover?.row === row;
			const isCursor = i === cursor;
			if (isHover || isCursor || selected?.event === row.event) {
				ctx.fillStyle = border;
				ctx.globalAlpha = 0.35;
				ctx.fillRect(0, y, frameW, ROW_H);
				ctx.globalAlpha = 1;
			}
			const indent = 6 + row.depth * INDENT;
			ctx.fillStyle = muted;
			ctx.textAlign = "left";
			if (row.hasChildren) ctx.fillText(collapsed.has(row.event.span_id) ? "▸" : "▾", indent, mid);
			const color = colorOf(row.event);
			ctx.fillStyle = color;
			ctx.fillRect(indent + 12, mid - 4, 3, 8);
			ctx.fillStyle = row.event.status === "error" ? color : fg;
			ctx.fillText(fitText(ctx, spanLabel(row.event), LABEL_W - indent - 26), indent + 20, mid);

			const x0 = px(row.time.start);
			const w = Math.max(MIN_BAR, px(row.time.end) - x0);
			ctx.fillStyle = color;
			ctx.globalAlpha = row.time.estimated ? 0.6 : 1;
			ctx.fillRect(x0, y + 5, w, ROW_H - 10);
			ctx.globalAlpha = 1;
			const dur = row.time.end - row.time.start;
			if (dur >= 1000) {
				ctx.fillStyle = muted;
				const label = `${row.time.estimated ? "~" : ""}${formatElapsed(dur)}`;
				const lw = ctx.measureText(label).width;
				const lx = x0 + w + 4 + lw < frameW ? x0 + w + 4 : x0 - lw - 4;
				ctx.fillText(label, lx, mid);
			}
		}
		ctx.strokeStyle = border;
		ctx.beginPath();
		ctx.moveTo(LABEL_W - 0.5, 0);
		ctx.lineTo(LABEL_W - 0.5, VIEW_H);
		ctx.stroke();
	});

	function rowAt(e: React.MouseEvent<HTMLElement>): { row: WaterfallRow; index: number } | null {
		const rect = e.currentTarget.getBoundingClientRect();
		const y = e.clientY - rect.top;
		const index = Math.floor((y + scrollTop) / ROW_H);
		const row = rows[index];
		return row ? { row, index } : null;
	}

	function toggle(row: WaterfallRow) {
		setCollapsed((prev) => {
			const next = new Set(prev);
			if (next.has(row.event.span_id)) next.delete(row.event.span_id);
			else next.add(row.event.span_id);
			return next;
		});
	}

	function onClick(e: React.MouseEvent<HTMLElement>) {
		const hit = rowAt(e);
		if (!hit) return;
		setCursor(hit.index);
		const x = e.clientX - e.currentTarget.getBoundingClientRect().left;
		const caretX = 6 + hit.row.depth * INDENT;
		if (hit.row.hasChildren && x >= caretX - 4 && x <= caretX + 12) toggle(hit.row);
		else open(hit.row);
	}

	function open(row: WaterfallRow) {
		setSelected(row);
		if (row.hasChildren && row !== focus && rows.length > 1) {
			setFocus(row);
			setCursor(0);
			if (scrollRef.current) scrollRef.current.scrollTop = 0;
		}
	}

	function unfocus() {
		setFocus(null);
		setCursor(0);
	}

	function onKey(e: React.KeyboardEvent<HTMLCanvasElement>) {
		const row = rows[cursor];
		let next = cursor;
		if (e.key === "ArrowDown") next = Math.min(rows.length - 1, cursor + 1);
		else if (e.key === "ArrowUp") next = Math.max(0, cursor - 1);
		else if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && row?.hasChildren) {
			const isCollapsed = collapsed.has(row.event.span_id);
			if (isCollapsed === (e.key === "ArrowRight")) toggle(row);
		} else if (e.key === "Enter" && row) open(row);
		else if (e.key === "Escape" && focus) unfocus();
		else return;
		e.preventDefault();
		setCursor(next);
		const el = scrollRef.current;
		if (el) {
			const top = next * ROW_H;
			if (top < el.scrollTop) el.scrollTop = top;
			else if (top + ROW_H > el.scrollTop + VIEW_H) el.scrollTop = top + ROW_H - VIEW_H;
		}
	}

	function collapseTo(kinds: string[]) {
		setCollapsed(new Set(events.filter((ev) => kinds.includes(ev.kind)).map((ev) => ev.span_id)));
	}

	return (
		<div>
			<div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
				{focus && (
					<span className="inline-flex min-w-0 items-center gap-2 rounded border border-primary/50 px-2 py-0.5 text-foreground">
						<span className="max-w-xs truncate">Focused: {spanLabel(focus.event)}</span>
						<button
							type="button"
							onClick={unfocus}
							className="text-muted-foreground hover:text-foreground"
						>
							Whole session
						</button>
					</span>
				)}
				<button
					type="button"
					onClick={() => collapseTo([])}
					className="rounded border px-2 py-0.5 hover:text-foreground"
				>
					Expand all
				</button>
				<button
					type="button"
					onClick={() => collapseTo(["turn", "subagent"])}
					className="rounded border px-2 py-0.5 hover:text-foreground"
				>
					Turns only
				</button>
				<button
					type="button"
					onClick={() => collapseTo(["prompt"])}
					className="rounded border px-2 py-0.5 hover:text-foreground"
				>
					Prompts only
				</button>
				<span>
					Click a span with children to focus the axis on it, ▸ folds it; arrow keys move, Enter
					opens, Esc leaves focus. Faded bars have estimated ends.
				</span>
			</div>
			<div ref={frameRef} className="relative rounded-lg border">
				<canvas
					ref={axisRef}
					style={{ width: frameW, height: AXIS_H }}
					aria-hidden
					className="block border-b"
				/>
				<div
					ref={scrollRef}
					onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
					className="relative overflow-y-auto"
					style={{ height: VIEW_H }}
				>
					<canvas
						ref={canvasRef}
						style={{
							width: frameW,
							height: VIEW_H,
							position: "sticky",
							top: 0,
							marginBottom: -VIEW_H,
						}}
						className="block focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
						role="img"
						aria-label={`Waterfall of ${rows.length} spans. Arrow keys move, Enter opens a span.`}
						tabIndex={0}
						onKeyDown={onKey}
						onMouseMove={(e) => {
							const hit = rowAt(e);
							const r = e.currentTarget.getBoundingClientRect();
							setHover(hit ? { row: hit.row, x: e.clientX - r.left, y: e.clientY - r.top } : null);
						}}
						onMouseLeave={() => setHover(null)}
						onClick={onClick}
					/>
					<div style={{ height: rows.length * ROW_H }} />
				</div>
				{hover && (
					<SpanTooltip
						event={hover.row.event}
						time={hover.row.time}
						x={hover.x}
						y={hover.y + AXIS_H}
					/>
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
