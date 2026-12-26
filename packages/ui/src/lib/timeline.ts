import type { SessionEvent } from "@husk/contracts";
import { IDLE_GAP_MS, eventStart, subagentOwners } from "./conversation";
import { isHarnessText } from "./prompt-text";
import { TOOL_CATEGORIES, type ToolCategory, toolCategory } from "./tool-category";

/** A span with no recorded end is drawn up to the next event, but never longer than this. */
export const OPEN_SPAN_CAP_MS = 60_000;

export type Lane = "you" | "model" | ToolCategory | "subagents";
export const LANES: Lane[] = ["you", "model", ...TOOL_CATEGORIES, "subagents"];

export interface Bar {
	lane: Lane;
	start: number;
	end: number;
	/** True when the end is inferred from the next event, not recorded. */
	estimated: boolean;
	event: SessionEvent;
}

export interface Marker {
	at: number;
	kind: "compaction";
	event: SessionEvent;
}

export interface Point {
	at: number;
	value: number;
}

export interface TimelineModel {
	bars: Bar[];
	markers: Marker[];
	/** Cumulative cost after each turn, subagent turns included. */
	cost: Point[];
	/** Context size (input + cache) of each main-thread turn. */
	context: Point[];
}

function laneOf(e: SessionEvent): Lane | null {
	switch (e.kind) {
		case "prompt":
			return isHarnessText(e.text ?? "") ? null : "you";
		case "turn":
			return "model";
		case "tool":
			return toolCategory(e.tool_name);
		case "subagent":
			return "subagents";
		default:
			return null;
	}
}

function recordedEnd(e: SessionEvent): number | null {
	if (e.ended_at) return Date.parse(e.ended_at);
	if (e.duration_ms !== null) return eventStart(e) + e.duration_ms;
	return null;
}

function nextStartAfter(starts: number[], t: number): number | null {
	let lo = 0;
	let hi = starts.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if ((starts[mid] ?? 0) <= t) lo = mid + 1;
		else hi = mid;
	}
	return starts[lo] ?? null;
}

export function timelineModel(events: SessionEvent[]): TimelineModel {
	const owners = subagentOwners(events);
	const main = events.filter((e) => owners.get(e.span_id) === null);
	const allStarts = main.map(eventStart).sort((a, b) => a - b);
	const turnStarts = main
		.filter((e) => e.kind === "turn" || e.kind === "prompt")
		.map(eventStart)
		.sort((a, b) => a - b);

	const bars: Bar[] = [];
	const markers: Marker[] = [];
	for (const e of main) {
		if (e.kind === "compaction") {
			markers.push({ at: eventStart(e), kind: "compaction", event: e });
			continue;
		}
		const lane = laneOf(e);
		if (!lane) continue;
		const start = eventStart(e);
		const recorded = recordedEnd(e);
		if (recorded !== null || lane === "you") {
			bars.push({ lane, start, end: recorded ?? start, estimated: false, event: e });
			continue;
		}
		const next = nextStartAfter(lane === "model" ? turnStarts : allStarts, start);
		const cap = start + (lane === "model" ? IDLE_GAP_MS : OPEN_SPAN_CAP_MS);
		bars.push({ lane, start, end: Math.min(next ?? cap, cap), estimated: true, event: e });
	}

	let total = 0;
	const cost: Point[] = events
		.filter((e) => e.kind === "turn" && (e.cost_usd ?? 0) > 0)
		.sort((x, y) => eventStart(x) - eventStart(y))
		.map((e) => {
			total += e.cost_usd ?? 0;
			return { at: eventStart(e), value: total };
		});

	const context: Point[] = main
		.filter((e) => e.kind === "turn")
		.map((e) => ({
			at: eventStart(e),
			value: (e.input_tokens ?? 0) + (e.cache_read_tokens ?? 0) + (e.cache_create_tokens ?? 0),
		}))
		.filter((p) => p.value > 0);

	return { bars, markers, cost, context };
}

export interface Axis {
	origin: number;
	/** Compressed milliseconds from the start of the session. */
	toX(t: number): number;
	/** Inverse of toX; a point inside a folded gap maps proportionally into it. */
	fromX(x: number): number;
	total: number;
	breaks: { x: number; ms: number }[];
}

/**
 * A time axis that is linear while something happens and folds every quiet
 * stretch longer than `gapThresholdMs` into `gapWidthMs`, so a session that
 * spans a lunch break still shows its work.
 */
export function compressedAxis(
	intervals: [number, number][],
	opts: { gapThresholdMs: number; gapWidthMs: number },
): Axis {
	const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
	const merged: [number, number][] = [];
	for (const [s, e] of sorted) {
		const last = merged[merged.length - 1];
		if (last && s <= last[1]) last[1] = Math.max(last[1], e);
		else merged.push([s, Math.max(s, e)]);
	}
	const origin = merged[0]?.[0] ?? 0;

	interface Segment {
		from: number;
		to: number;
		x: number;
		width: number;
	}
	const segments: Segment[] = [];
	const breaks: { x: number; ms: number }[] = [];
	let x = 0;
	merged.forEach(([s, e], i) => {
		if (i > 0) {
			const prevEnd = merged[i - 1]?.[1] ?? s;
			const gap = s - prevEnd;
			const width = gap > opts.gapThresholdMs ? opts.gapWidthMs : gap;
			if (gap > opts.gapThresholdMs) breaks.push({ x, ms: gap });
			segments.push({ from: prevEnd, to: s, x, width });
			x += width;
		}
		segments.push({ from: s, to: e, x, width: e - s });
		x += e - s;
	});

	function firstSegment(reaches: (seg: Segment) => boolean): Segment | undefined {
		let lo = 0;
		let hi = segments.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			const seg = segments[mid];
			if (seg && reaches(seg)) hi = mid;
			else lo = mid + 1;
		}
		return segments[lo];
	}

	function toX(t: number): number {
		const first = segments[0];
		if (!first || t <= first.from) return t - origin;
		const seg = firstSegment((s) => t <= s.to);
		if (!seg) return x + (t - (merged[merged.length - 1]?.[1] ?? origin));
		const span = seg.to - seg.from;
		return seg.x + (span === 0 ? 0 : ((t - seg.from) / span) * seg.width);
	}

	function fromX(px: number): number {
		const first = segments[0];
		if (!first || px <= 0) return origin + px;
		const seg = firstSegment((s) => px <= s.x + s.width);
		if (!seg) return (merged[merged.length - 1]?.[1] ?? origin) + (px - x);
		const f = seg.width === 0 ? 0 : (px - seg.x) / seg.width;
		return seg.from + f * (seg.to - seg.from);
	}

	return { origin, toX, fromX, total: x, breaks };
}

export interface RangeSummary {
	prompts: number;
	turns: number;
	tools: number;
	failed: number;
	subagents: number;
	costUsd: number;
}

/** What happened between two instants: every bar that starts inside [from, to] counts once. */
export function summarizeRange(model: TimelineModel, from: number, to: number): RangeSummary {
	const lo = Math.min(from, to);
	const hi = Math.max(from, to);
	const out: RangeSummary = { prompts: 0, turns: 0, tools: 0, failed: 0, subagents: 0, costUsd: 0 };
	for (const b of model.bars) {
		if (b.start < lo || b.start > hi) continue;
		if (b.lane === "you") out.prompts++;
		else if (b.lane === "model") {
			out.turns++;
			out.costUsd += b.event.cost_usd ?? 0;
		} else if (b.lane === "subagents") out.subagents++;
		else out.tools++;
		if (b.event.status === "error") out.failed++;
	}
	return out;
}
