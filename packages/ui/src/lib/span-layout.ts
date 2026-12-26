import type { SessionEvent } from "@husk/contracts";
import { IDLE_GAP_MS, eventStart, subagentOwners } from "./conversation";
import { type TreeNode, buildSessionTree } from "./session-tree";
import { OPEN_SPAN_CAP_MS } from "./timeline";

export interface SpanTime {
	start: number;
	end: number;
	/** True when the end is inferred from the next event, not recorded. */
	estimated: boolean;
}

function recordedEnd(e: SessionEvent): number | null {
	if (e.ended_at) return Date.parse(e.ended_at);
	if (e.duration_ms !== null) return eventStart(e) + e.duration_ms;
	return null;
}

function firstAfter(sorted: number[], t: number): number | null {
	let lo = 0;
	let hi = sorted.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if ((sorted[mid] ?? 0) <= t) lo = mid + 1;
		else hi = mid;
	}
	return sorted[lo] ?? null;
}

/**
 * Start and end of every span. Where the source recorded no end, a span runs
 * to the next event in its own thread (main or one subagent), or to the end
 * of the subagent it belongs to, capped so an idle span does not stretch for
 * hours.
 */
export function spanTimes(events: SessionEvent[]): Map<string, SpanTime> {
	const owners = subagentOwners(events);
	const threads = new Map<string | null, SessionEvent[]>();
	for (const e of events) {
		const o = owners.get(e.span_id) ?? null;
		const list = threads.get(o);
		if (list) list.push(e);
		else threads.set(o, [e]);
	}
	const times = new Map<string, SpanTime>();

	function place(thread: string | null, threadEnd: number | null) {
		const list = threads.get(thread) ?? [];
		const all = list.map(eventStart).sort((a, b) => a - b);
		const turns = list
			.filter((e) => e.kind === "turn" || e.kind === "prompt")
			.map(eventStart)
			.sort((a, b) => a - b);
		for (const e of list) {
			const start = eventStart(e);
			const recorded = recordedEnd(e);
			if (recorded !== null || e.kind === "prompt") {
				times.set(e.span_id, { start, end: recorded ?? start, estimated: false });
				continue;
			}
			const isTurn = e.kind === "turn";
			const cap = start + (isTurn ? IDLE_GAP_MS : OPEN_SPAN_CAP_MS);
			const next = firstAfter(isTurn ? turns : all, start) ?? threadEnd ?? cap;
			times.set(e.span_id, { start, end: Math.max(start, Math.min(next, cap)), estimated: true });
		}
		for (const e of list) {
			if (e.kind === "subagent") place(e.span_id, times.get(e.span_id)?.end ?? null);
		}
	}

	place(null, null);
	return times;
}

export interface WaterfallRow {
	event: SessionEvent;
	depth: number;
	hasChildren: boolean;
	time: SpanTime;
}

/** The span tree flattened in display order; children of `collapsed` spans are left out. */
export function waterfallRows(
	events: SessionEvent[],
	times: Map<string, SpanTime>,
	collapsed: Set<string>,
): WaterfallRow[] {
	const rows: WaterfallRow[] = [];
	function visit(node: TreeNode, depth: number) {
		const time = times.get(node.event.span_id);
		if (!time) return;
		rows.push({ event: node.event, depth, hasChildren: node.children.length > 0, time });
		if (collapsed.has(node.event.span_id)) return;
		for (const c of node.children) visit(c, depth + 1);
	}
	for (const root of buildSessionTree(events)) visit(root, 0);
	return rows;
}

export interface FlameBar {
	event: SessionEvent;
	row: number;
	depth: number;
	time: SpanTime;
}

/**
 * Spans stacked by tree depth. Spans at one depth that overlap in time (parallel
 * tool calls, concurrent subagents) are packed into extra rows, so parallel
 * work shows as height.
 */
export function flameLayout(
	events: SessionEvent[],
	times: Map<string, SpanTime>,
): { bars: FlameBar[]; rowCount: number } {
	const byDepth = new Map<number, { event: SessionEvent; time: SpanTime }[]>();
	function visit(node: TreeNode, depth: number) {
		const time = times.get(node.event.span_id);
		if (time) {
			const list = byDepth.get(depth);
			if (list) list.push({ event: node.event, time });
			else byDepth.set(depth, [{ event: node.event, time }]);
		}
		for (const c of node.children) visit(c, depth + 1);
	}
	for (const root of buildSessionTree(events)) visit(root, 0);

	const bars: FlameBar[] = [];
	let rowOffset = 0;
	const depths = [...byDepth.keys()].sort((a, b) => a - b);
	for (const depth of depths) {
		const items = (byDepth.get(depth) ?? []).sort((a, b) => a.time.start - b.time.start);
		const laneEnds: number[] = [];
		for (const item of items) {
			let lane = laneEnds.findIndex((end) => end <= item.time.start);
			if (lane === -1) {
				lane = laneEnds.length;
				laneEnds.push(item.time.end);
			} else laneEnds[lane] = item.time.end;
			bars.push({ event: item.event, row: rowOffset + lane, depth, time: item.time });
		}
		rowOffset += Math.max(1, laneEnds.length);
	}
	return { bars, rowCount: rowOffset };
}

/** The row for `spanId` and every row under it, depths kept. */
export function subtreeRows(rows: WaterfallRow[], spanId: string): WaterfallRow[] {
	const at = rows.findIndex((r) => r.event.span_id === spanId);
	const root = rows[at];
	if (!root) return rows;
	let end = at + 1;
	while (end < rows.length && (rows[end]?.depth ?? 0) > root.depth) end++;
	return rows.slice(at, end);
}
