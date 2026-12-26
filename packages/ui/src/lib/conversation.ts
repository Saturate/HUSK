import type { SessionEvent } from "@husk/contracts";
import { type ToolCategory, toolCategory } from "./tool-category";

/** Quiet stretches longer than this are folded into one "idle" line. */
export const IDLE_GAP_MS = 5 * 60_000;

export interface Stats {
	turns: number;
	tools: number;
	errors: number;
	costUsd: number;
	contextPeak: number;
	startedAt: number;
	durationMs: number;
}

export type ChatItem =
	| { type: "reply"; key: string; event: SessionEvent; turn: SessionEvent | null }
	| { type: "tools"; key: string; events: SessionEvent[] }
	| { type: "subagent"; key: string; event: SessionEvent; children: ChatItem[]; stats: Stats }
	| { type: "compaction"; key: string; event: SessionEvent }
	| { type: "event"; key: string; event: SessionEvent }
	| { type: "gap"; key: string; ms: number };

export interface Exchange {
	key: string;
	prompt: SessionEvent | null;
	gapBeforeMs: number;
	items: ChatItem[];
	stats: Stats;
}

export function eventStart(e: SessionEvent): number {
	return Date.parse(e.started_at);
}

export function eventEnd(e: SessionEvent): number {
	if (e.ended_at) return Date.parse(e.ended_at);
	return eventStart(e) + (e.duration_ms ?? 0);
}

function contextOf(e: SessionEvent): number {
	return (e.input_tokens ?? 0) + (e.cache_read_tokens ?? 0) + (e.cache_create_tokens ?? 0);
}

export function statsOf(events: SessionEvent[]): Stats {
	let start = Number.POSITIVE_INFINITY;
	let end = Number.NEGATIVE_INFINITY;
	const stats: Stats = {
		turns: 0,
		tools: 0,
		errors: 0,
		costUsd: 0,
		contextPeak: 0,
		startedAt: 0,
		durationMs: 0,
	};
	for (const e of events) {
		if (e.kind === "turn") {
			stats.turns++;
			stats.contextPeak = Math.max(stats.contextPeak, contextOf(e));
		}
		if (e.kind === "tool") stats.tools++;
		if (e.status === "error") stats.errors++;
		stats.costUsd += e.cost_usd ?? 0;
		start = Math.min(start, eventStart(e));
		end = Math.max(end, eventEnd(e));
	}
	if (events.length > 0) {
		stats.startedAt = start;
		stats.durationMs = end - start;
	}
	return stats;
}

/** For every span, the subagent span whose work it is, or null for the main thread. */
export function subagentOwners(events: SessionEvent[]): Map<string, string | null> {
	const byId = new Map(events.map((e) => [e.span_id, e]));
	const owner = new Map<string, string | null>();
	for (const e of events) {
		const seen = new Set<string>([e.span_id]);
		let parentId = e.parent_span_id;
		let result: string | null = null;
		while (parentId && !seen.has(parentId)) {
			seen.add(parentId);
			const parent = byId.get(parentId);
			if (!parent) break;
			if (parent.kind === "subagent") {
				result = parent.span_id;
				break;
			}
			parentId = parent.parent_span_id;
		}
		owner.set(e.span_id, result);
	}
	return owner;
}

/** Splits events into the main thread and each subagent's own work. */
function threads(events: SessionEvent[]) {
	const owner = subagentOwners(events);
	const main: SessionEvent[] = [];
	const bySubagent = new Map<string, SessionEvent[]>();
	for (const e of events) {
		const o = owner.get(e.span_id) ?? null;
		if (o === null) main.push(e);
		else {
			const list = bySubagent.get(o);
			if (list) list.push(e);
			else bySubagent.set(o, [e]);
		}
	}

	function withDescendants(list: SessionEvent[]): SessionEvent[] {
		return list.flatMap((e) =>
			e.kind === "subagent" ? [e, ...withDescendants(bySubagent.get(e.span_id) ?? [])] : [e],
		);
	}

	return { main, bySubagent, withDescendants };
}

function buildItems(
	list: SessionEvent[],
	bySubagent: Map<string, SessionEvent[]>,
	withDescendants: (l: SessionEvent[]) => SessionEvent[],
	lastEndAtStart: number,
): ChatItem[] {
	const items: ChatItem[] = [];
	let lastEnd = lastEndAtStart;
	let pendingGap = 0;
	const turns = new Map(list.filter((e) => e.kind === "turn").map((e) => [e.span_id, e]));

	for (const e of list) {
		const start = eventStart(e);
		if (Number.isFinite(lastEnd) && start - lastEnd > pendingGap) pendingGap = start - lastEnd;
		lastEnd = Math.max(Number.isFinite(lastEnd) ? lastEnd : start, eventEnd(e));
		if (e.kind === "turn") continue;

		if (pendingGap > IDLE_GAP_MS)
			items.push({ type: "gap", key: `gap-${e.span_id}`, ms: pendingGap });
		pendingGap = 0;

		const last = items[items.length - 1];
		if (e.kind === "tool") {
			if (last?.type === "tools") last.events.push(e);
			else items.push({ type: "tools", key: e.span_id, events: [e] });
		} else if (e.kind === "reply") {
			items.push({
				type: "reply",
				key: e.span_id,
				event: e,
				turn: (e.parent_span_id && turns.get(e.parent_span_id)) || null,
			});
		} else if (e.kind === "compaction") {
			items.push({ type: "compaction", key: e.span_id, event: e });
		} else if (e.kind === "subagent") {
			const own = bySubagent.get(e.span_id) ?? [];
			items.push({
				type: "subagent",
				key: e.span_id,
				event: e,
				children: buildItems(own, bySubagent, withDescendants, eventStart(e)),
				stats: statsOf(withDescendants(own)),
			});
		} else {
			items.push({ type: "event", key: e.span_id, event: e });
		}
	}
	return items;
}

/** Events (oldest first) as exchanges: one prompt and everything the agent did until the next. */
export function buildConversation(events: SessionEvent[]): Exchange[] {
	const { main, bySubagent, withDescendants } = threads(events);
	const groups: { prompt: SessionEvent | null; events: SessionEvent[]; gapBeforeMs: number }[] = [];
	let lastEnd = Number.NaN;

	for (const e of main) {
		const start = eventStart(e);
		if (e.kind === "prompt") {
			groups.push({
				prompt: e,
				events: [],
				gapBeforeMs: Number.isFinite(lastEnd) ? Math.max(0, start - lastEnd) : 0,
			});
		} else {
			if (groups.length === 0) groups.push({ prompt: null, events: [], gapBeforeMs: 0 });
			groups[groups.length - 1]?.events.push(e);
		}
		lastEnd = Number.isFinite(lastEnd) ? Math.max(lastEnd, eventEnd(e)) : eventEnd(e);
	}

	return groups.map((g) => {
		const own = g.prompt ? [g.prompt, ...g.events] : g.events;
		return {
			key: g.prompt?.span_id ?? `start-${g.events[0]?.span_id ?? "empty"}`,
			prompt: g.prompt,
			gapBeforeMs: g.gapBeforeMs,
			items: buildItems(
				g.events,
				bySubagent,
				withDescendants,
				g.prompt ? eventEnd(g.prompt) : Number.NaN,
			),
			stats: statsOf(withDescendants(own)),
		};
	});
}

export interface Match {
	spanId: string;
	/** Keys of the folded groups (tool runs, subagents) to open to show the match, outermost first. */
	containers: string[];
}

function matchesText(e: SessionEvent, needle: string): boolean {
	return [e.text, e.input_preview, e.tool_name].some(
		(t) => t?.toLowerCase().includes(needle) ?? false,
	);
}

type EventTest = (e: SessionEvent) => boolean;

function itemMatches(items: ChatItem[], test: EventTest, containers: string[]): Match[] {
	return items.flatMap((item): Match[] => {
		switch (item.type) {
			case "tools":
				return item.events
					.filter(test)
					.map((e) => ({ spanId: e.span_id, containers: [...containers, item.key] }));
			case "subagent": {
				const self = test(item.event) ? [{ spanId: item.event.span_id, containers }] : [];
				return [...self, ...itemMatches(item.children, test, [...containers, item.key])];
			}
			case "gap":
				return [];
			default:
				return test(item.event) ? [{ spanId: item.event.span_id, containers }] : [];
		}
	});
}

function matchesWhere(exchanges: Exchange[], test: EventTest): Match[] {
	return exchanges.flatMap((ex) => [
		...(ex.prompt && test(ex.prompt) ? [{ spanId: ex.prompt.span_id, containers: [] }] : []),
		...itemMatches(ex.items, test, []),
	]);
}

/**
 * Where a span shows up in the chat, with the folds to open. A turn has no row of its own,
 * so it resolves to the first row it produced.
 */
export function locateSpan(exchanges: Exchange[], spanId: string): Match | null {
	return (
		matchesWhere(exchanges, (e) => e.span_id === spanId)[0] ??
		matchesWhere(exchanges, (e) => e.parent_span_id === spanId)[0] ??
		null
	);
}

export function findMatches(exchanges: Exchange[], query: string): Match[] {
	const needle = query.trim().toLowerCase();
	if (!needle) return [];
	return matchesWhere(exchanges, (e) => matchesText(e, needle));
}

export type MinimapLane = "message" | "tool" | "marker";

export interface MinimapMark {
	index: number;
	lane: MinimapLane;
	kind: "prompt" | "reply" | ToolCategory | "error" | "compaction" | "subagent";
	event: SessionEvent;
}

/**
 * The chat as a strip of marks in reading order, one slot per row, so idle hours take no room
 * and a slot maps straight to a row. Subagent work stays folded behind its marker.
 */
export function minimapMarks(exchanges: Exchange[]): { marks: MinimapMark[]; slots: number } {
	const marks: MinimapMark[] = [];
	let index = 0;
	for (const ex of exchanges) {
		if (ex.prompt)
			marks.push({ index: index++, lane: "message", kind: "prompt", event: ex.prompt });
		for (const item of ex.items) {
			switch (item.type) {
				case "reply":
					marks.push({ index: index++, lane: "message", kind: "reply", event: item.event });
					break;
				case "tools":
					for (const e of item.events) {
						const at = index++;
						marks.push({ index: at, lane: "tool", kind: toolCategory(e.tool_name), event: e });
						if (e.status === "error")
							marks.push({ index: at, lane: "marker", kind: "error", event: e });
					}
					break;
				case "subagent":
					marks.push({ index: index++, lane: "marker", kind: "subagent", event: item.event });
					break;
				case "compaction":
					marks.push({ index: index++, lane: "marker", kind: "compaction", event: item.event });
					break;
				default:
					break;
			}
		}
	}
	return { marks, slots: index };
}

/** Most tool calls running at the same moment within a run; 1 means they ran one after another. */
export function maxParallel(events: SessionEvent[]): number {
	const edges = events.flatMap((e) => {
		const start = eventStart(e);
		return [
			{ t: start, d: 1 },
			{ t: Math.max(start, eventEnd(e)), d: -1 },
		];
	});
	edges.sort((a, b) => a.t - b.t || a.d - b.d);
	let running = 0;
	let peak = 0;
	for (const edge of edges) {
		running += edge.d;
		peak = Math.max(peak, running);
	}
	return peak;
}
