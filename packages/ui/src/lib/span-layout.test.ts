import { describe, expect, test } from "bun:test";
import type { SessionEvent } from "@husk/contracts";
import { flameLayout, spanTimes, subtreeRows, waterfallRows } from "./span-layout";

const T0 = Date.parse("2026-12-01T10:00:00Z");

function ev(
	kind: string,
	id: string,
	atSec: number,
	parent: string | null = null,
	over: Partial<SessionEvent> = {},
): SessionEvent {
	return {
		span_id: id,
		parent_span_id: parent,
		kind,
		name: kind,
		tool_name: null,
		status: "ok",
		started_at: new Date(T0 + atSec * 1000).toISOString(),
		ended_at: null,
		duration_ms: null,
		model: null,
		input_tokens: null,
		output_tokens: null,
		cache_read_tokens: null,
		cache_create_tokens: null,
		cost_usd: null,
		exit_code: null,
		linked_trace_id: null,
		text: null,
		input_preview: null,
		has_output: false,
		...over,
	};
}

const events = [
	ev("prompt", "p", 0),
	ev("turn", "t1", 1),
	ev("tool", "a", 2, "t1", { duration_ms: 5000 }),
	ev("tool", "b", 3, "t1", { duration_ms: 2000 }),
	ev("subagent", "s", 4, "t1", { ended_at: new Date(T0 + 20_000).toISOString() }),
	ev("turn", "st", 5, "s"),
	ev("tool", "sa", 6, "st"),
	ev("turn", "t2", 30),
];

describe("spanTimes", () => {
	test("uses recorded ends and estimates the rest within the span's own thread", () => {
		const times = spanTimes(events);
		expect(times.get("a")).toEqual({ start: T0 + 2000, end: T0 + 7000, estimated: false });
		expect(times.get("t1")).toEqual({ start: T0 + 1000, end: T0 + 30_000, estimated: true });
		expect(times.get("st")?.end).toBe(T0 + 20_000);
		expect(times.get("sa")).toEqual({ start: T0 + 6000, end: T0 + 20_000, estimated: true });
	});
});

describe("waterfallRows", () => {
	test("pre-order rows with depth; collapsed spans hide their children", () => {
		const rows = waterfallRows(events, spanTimes(events), new Set());
		expect(rows.map((r) => `${r.depth}:${r.event.span_id}`)).toEqual([
			"0:p",
			"1:t1",
			"2:a",
			"2:b",
			"2:s",
			"3:st",
			"4:sa",
			"1:t2",
		]);
		expect(rows.find((r) => r.event.span_id === "s")?.hasChildren).toBe(true);
		const folded = waterfallRows(events, spanTimes(events), new Set(["t1"]));
		expect(folded.map((r) => r.event.span_id)).toEqual(["p", "t1", "t2"]);
		expect(subtreeRows(rows, "s").map((r) => r.event.span_id)).toEqual(["s", "st", "sa"]);
		expect(subtreeRows(rows, "missing")).toBe(rows);
	});
});

describe("flameLayout", () => {
	test("overlapping spans at one depth get their own lanes", () => {
		const layout = flameLayout(events, spanTimes(events));
		const lane = (id: string) => layout.bars.find((b) => b.event.span_id === id)?.row;
		expect(lane("p")).toBe(0);
		expect(lane("t1")).toBe(1);
		expect(lane("t2")).toBe(1);
		expect(lane("a")).toBe(2);
		expect(new Set([lane("a"), lane("b"), lane("s")]).size).toBe(3);
		expect(layout.rowCount).toBe(7);
	});
});
