import type { SessionEvent } from "@husk/contracts";
import { useMemo } from "react";
import { IDLE_GAP_MS } from "../../../lib/conversation";
import { promptLine } from "../../../lib/prompt-text";
import type { SpanTime } from "../../../lib/span-layout";
import { type Axis, compressedAxis } from "../../../lib/timeline";
import { type ColorMode, STATUS, seriesColors, useColorMode } from "../../../lib/viz/palette";

/** Span kinds in categorical slot order, so each kind keeps its colour in every July view. */
const KIND_ORDER = ["prompt", "subagent", "tool", "reply", "compaction", "other", "turn"];

export function kindColors(mode: ColorMode): Record<string, string> {
	return seriesColors(KIND_ORDER, mode);
}

export function useKindColors(): (e: SessionEvent) => string {
	const mode = useColorMode();
	return useMemo(() => {
		const colors = kindColors(mode);
		return (e: SessionEvent) =>
			e.status === "error" ? STATUS.critical : (colors[e.kind] ?? colors.other ?? "#888");
	}, [mode]);
}

export function themeColor(name: string, fallback: string): string {
	const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
	return v || fallback;
}

/** Sizes the canvas backing store for the device pixel ratio and returns a cleared context. */
export function prepareCanvas(
	canvas: HTMLCanvasElement | null,
	width: number,
	height: number,
): CanvasRenderingContext2D | null {
	const ctx = canvas?.getContext("2d");
	if (!canvas || !ctx || width <= 0) return null;
	const dpr = window.devicePixelRatio || 1;
	if (canvas.width !== Math.round(width * dpr)) canvas.width = Math.round(width * dpr);
	if (canvas.height !== Math.round(height * dpr)) canvas.height = Math.round(height * dpr);
	ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
	ctx.clearRect(0, 0, width, height);
	ctx.font = "11px ui-sans-serif, system-ui, sans-serif";
	ctx.textAlign = "left";
	ctx.textBaseline = "alphabetic";
	ctx.globalAlpha = 1;
	return ctx;
}

export function spanLabel(e: SessionEvent): string {
	if (e.kind === "tool") return `${e.tool_name ?? e.name} ${e.input_preview ?? ""}`;
	if (e.kind === "subagent") return `subagent ${e.text?.split("\n")[0] ?? e.name}`;
	if (e.kind === "prompt") return `prompt ${promptLine(e.text)}`;
	if (e.kind === "reply") return `reply ${e.text?.split("\n")[0] ?? ""}`;
	if (e.kind === "turn") return `turn ${e.model?.replace(/^claude-/, "") ?? ""}`;
	return e.name;
}

/** Cuts text to fit `maxWidth` pixels, measuring with the context's current font. */
export function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
	if (maxWidth <= 8) return "";
	if (ctx.measureText(text).width <= maxWidth) return text;
	let lo = 0;
	let hi = text.length;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (ctx.measureText(`${text.slice(0, mid)}…`).width <= maxWidth) lo = mid;
		else hi = mid - 1;
	}
	return lo === 0 ? "" : `${text.slice(0, lo)}…`;
}

const GAP_PX = 24;
const MAX_GAP_SHARE = 0.3;

/**
 * A time axis for `width` pixels with idle stretches over five minutes
 * folded to at most 24 px each (and at most 30% of the width together).
 */
export function fitAxis(times: SpanTime[], width: number): { axis: Axis; scale: number } {
	const intervals = times.map((t): [number, number] => [t.start, t.end]);
	const probe = compressedAxis(intervals, { gapThresholdMs: IDLE_GAP_MS, gapWidthMs: 0 });
	const gapPx = Math.min(GAP_PX, (width * MAX_GAP_SHARE) / Math.max(1, probe.breaks.length));
	const gapMs =
		(gapPx / Math.max(1, width - probe.breaks.length * gapPx)) * Math.max(1, probe.total);
	const axis = compressedAxis(intervals, { gapThresholdMs: IDLE_GAP_MS, gapWidthMs: gapMs });
	return { axis, scale: width / Math.max(1, axis.total) };
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Tick label precise enough for the time range on screen. */
export function tickLabel(t: number, rangeMs: number): string {
	if (rangeMs > DAY_MS) {
		return new Date(t).toLocaleString(undefined, {
			weekday: "short",
			hour: "2-digit",
			minute: "2-digit",
		});
	}
	return new Date(t).toLocaleTimeString(undefined, {
		hour: "2-digit",
		minute: "2-digit",
		second: rangeMs < HOUR_MS ? "2-digit" : undefined,
	});
}
