import { useEffect, useMemo, useRef, useState } from "react";
import { useElementWidth } from "../../components/charts/shared";
import {
	type Exchange,
	type MinimapLane,
	type MinimapMark,
	minimapMarks,
} from "../../lib/conversation";
import { TOOL_CATEGORY_COLORS, TOOL_CATEGORY_LABELS, toolCategory } from "../../lib/tool-category";
import { STATUS, useColorMode } from "../../lib/viz/palette";

const HEIGHT = 36;
const LANE_H = 10;
const PAD_Y = 3;
const HIT_PX = 4;
const LANES: MinimapLane[] = ["message", "tool", "marker"];
const HIT_ORDER: MinimapLane[] = ["marker", "tool", "message"];
const MARKER_COLORS = { error: STATUS.critical, compaction: "#e69f00", subagent: "#009e73" };

function laneTop(lane: MinimapLane): number {
	return PAD_Y + LANES.indexOf(lane) * (LANE_H + 1);
}

function describe(m: MinimapMark): string {
	const e = m.event;
	switch (m.kind) {
		case "prompt":
			return `You: ${e.text?.slice(0, 80) ?? ""}`;
		case "reply":
			return `Reply: ${e.text?.slice(0, 80) ?? ""}`;
		case "compaction":
			return "Context compacted";
		case "subagent":
			return `Subagent ${e.name.replace(/^subagent\//, "")}`;
		case "error":
			return `Failed: ${e.tool_name ?? e.name} ${e.input_preview ?? ""}`;
		default:
			return `${TOOL_CATEGORY_LABELS[toolCategory(e.tool_name)]} · ${e.tool_name ?? e.name} ${e.input_preview ?? ""}`;
	}
}

/** The whole chat as a strip: where the prompts, tool bursts, failures and compactions are. */
export function ChatMinimap({
	exchanges,
	onJump,
}: { exchanges: Exchange[]; onJump: (spanId: string) => void }) {
	const mode = useColorMode();
	const [frameRef, width] = useElementWidth<HTMLDivElement>();
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const { marks, slots } = useMemo(() => minimapMarks(exchanges), [exchanges]);
	const [hover, setHover] = useState<{ mark: MinimapMark; x: number } | null>(null);
	const xOf = (index: number) => ((index + 0.5) / Math.max(1, slots)) * width;

	useEffect(() => {
		const canvas = canvasRef.current;
		const ctx = canvas?.getContext("2d");
		if (!canvas || !ctx || width === 0) return;
		const dpr = window.devicePixelRatio || 1;
		canvas.width = Math.round(width * dpr);
		canvas.height = HEIGHT * dpr;
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.clearRect(0, 0, width, HEIGHT);
		const muted =
			getComputedStyle(document.documentElement).getPropertyValue("--muted-foreground").trim() ||
			"#999";
		const tools = TOOL_CATEGORY_COLORS[mode];
		const slotW = width / Math.max(1, slots);
		for (const m of marks) {
			const x = xOf(m.index);
			const top = laneTop(m.lane);
			if (m.lane === "message") {
				ctx.fillStyle = m.kind === "prompt" ? muted : "#56b4e9";
				ctx.fillRect(Math.round(x), top, 1, LANE_H);
			} else if (m.lane === "tool") {
				ctx.fillStyle = tools[toolCategory(m.event.tool_name)];
				ctx.fillRect(
					x - Math.max(1, slotW) / 2,
					top + 1,
					Math.max(1, Math.min(2, slotW)),
					LANE_H - 2,
				);
			} else {
				ctx.fillStyle =
					m.kind === "error" || m.kind === "compaction" || m.kind === "subagent"
						? MARKER_COLORS[m.kind]
						: muted;
				ctx.fillRect(x - 1.5, top + 3.5, 3, 3);
			}
		}
		if (hover) {
			ctx.fillStyle = muted;
			ctx.globalAlpha = 0.5;
			ctx.fillRect(Math.round(hover.x), 0, 1, HEIGHT);
			ctx.globalAlpha = 1;
		}
	});

	function hitTest(clientX: number, rect: DOMRect): MinimapMark | null {
		const x = clientX - rect.left;
		let best: MinimapMark | null = null;
		let bestScore = Number.POSITIVE_INFINITY;
		for (const m of marks) {
			const d = Math.abs(xOf(m.index) - x);
			if (d > HIT_PX) continue;
			const score = HIT_ORDER.indexOf(m.lane) * HIT_PX + d;
			if (score < bestScore) {
				best = m;
				bestScore = score;
			}
		}
		return best;
	}

	const notable = useMemo(() => marks.filter((m) => m.lane === "marker"), [marks]);

	function onKey(e: React.KeyboardEvent<HTMLCanvasElement>) {
		if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
			e.preventDefault();
			const at = hover ? notable.indexOf(hover.mark) : -1;
			const next =
				notable[
					e.key === "ArrowRight" ? Math.min(notable.length - 1, at + 1) : Math.max(0, at - 1)
				];
			if (next) setHover({ mark: next, x: xOf(next.index) });
		} else if (e.key === "Enter" && hover) {
			onJump(hover.mark.event.span_id);
		} else if (e.key === "Escape") {
			setHover(null);
		}
	}

	if (slots < 2) return null;

	return (
		<div ref={frameRef} className="relative mb-3">
			<canvas
				ref={canvasRef}
				style={{ width, height: HEIGHT }}
				className="block cursor-pointer rounded-md bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				aria-label={`Overview of ${slots} chat rows. Click to jump; arrow keys step through failures, compactions and subagents, Enter jumps.`}
				role="img"
				tabIndex={0}
				onKeyDown={onKey}
				onMouseMove={(e) => {
					const mark = hitTest(e.clientX, e.currentTarget.getBoundingClientRect());
					setHover(mark ? { mark, x: xOf(mark.index) } : null);
				}}
				onMouseLeave={() => setHover(null)}
				onClick={(e) => {
					const mark = hitTest(e.clientX, e.currentTarget.getBoundingClientRect());
					if (mark) onJump(mark.event.span_id);
				}}
			/>
			{hover && (
				<div
					className="pointer-events-none absolute bottom-full z-20 mb-1 max-w-md truncate rounded-full border bg-popover px-2.5 py-0.5 text-xs text-popover-foreground shadow-sm"
					style={{
						left: Math.min(Math.max(0, hover.x - 120), Math.max(0, width - 260)),
					}}
				>
					{describe(hover.mark)}
				</div>
			)}
		</div>
	);
}
