import { describe, expect, test } from "bun:test";
import type { SessionEvent } from "@husk/contracts";
import { compressedAxis, summarizeRange, timelineModel } from "./timeline";

const T0 = Date.parse("2026-12-01T10:00:00Z");

function ev(
	kind: string,
	id: string,
	atSec: number,
	over: Partial<SessionEvent> = {},
): SessionEvent {
	return {
		span_id: id,
		parent_span_id: null,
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

describe("compressedAxis", () => {
	test("keeps active time linear and shrinks long gaps to a fixed width", () => {
		const axis = compressedAxis(
			[
				[0, 10_000],
				[20_000, 30_000],
				[3_630_000, 3_640_000],
			],
			{ gapThresholdMs: 300_000, gapWidthMs: 60_000 },
		);
		expect(axis.toX(0)).toBe(0);
		expect(axis.toX(25_000)).toBe(25_000);
		expect(axis.toX(3_630_000)).toBe(30_000 + 60_000);
		expect(axis.total).toBe(30_000 + 60_000 + 10_000);
		expect(axis.breaks).toEqual([{ x: 30_000, ms: 3_600_000 }]);
		for (const t of [5_000, 25_000, 3_635_000]) expect(axis.fromX(axis.toX(t))).toBeCloseTo(t, 0);
	});

	test("a time inside a folded gap maps into the break", () => {
		const axis = compressedAxis(
			[
				[0, 1000],
				[1_001_000, 1_002_000],
			],
			{ gapThresholdMs: 300_000, gapWidthMs: 60_000 },
		);
		expect(axis.toX(501_000)).toBeCloseTo(1000 + 30_000, 0);
	});
});

describe("timelineModel", () => {
	test("only messages the user typed count as prompts", () => {
		const model = timelineModel([
			ev("prompt", "instructions", 0, { text: "# AGENTS.md instructions\n" }),
			ev("prompt", "typed", 1, { text: "fix the build" }),
			ev("prompt", "notification", 2, { text: "<task-notification>done</task-notification>" }),
		]);
		expect(model.bars.map((b) => b.event.span_id)).toEqual(["typed"]);
		expect(summarizeRange(model, T0, T0 + 10_000).prompts).toBe(1);
	});

	test("puts events in lanes and estimates ends that the source did not record", () => {
		const model = timelineModel([
			ev("prompt", "p", 0),
			ev("turn", "t1", 1, { cost_usd: 0.5, input_tokens: 10, cache_read_tokens: 990 }),
			ev("tool", "a", 2, { parent_span_id: "t1", tool_name: "Bash" }),
			ev("tool", "b", 3, { parent_span_id: "t1", tool_name: "Read", duration_ms: 100 }),
			ev("turn", "t2", 6, { cost_usd: 0.25, input_tokens: 5, cache_read_tokens: 1995 }),
			ev("reply", "r", 7, { parent_span_id: "t2" }),
			ev("compaction", "c", 9),
			ev("subagent", "s", 10, { ended_at: new Date(T0 + 40_000).toISOString() }),
		]);
		const lane = (name: string) =>
			model.bars.filter((b) => b.lane === name).map((b) => b.event.span_id);
		expect(lane("you")).toEqual(["p"]);
		expect(lane("model")).toEqual(["t1", "t2"]);
		expect(lane("exec")).toEqual(["a"]);
		expect(lane("read")).toEqual(["b"]);
		expect(lane("subagents")).toEqual(["s"]);
		const tool = model.bars.find((b) => b.event.span_id === "a");
		expect(tool?.end - (tool?.start ?? 0)).toBe(1000);
		expect(tool?.estimated).toBe(true);
		const turn1 = model.bars.find((b) => b.event.span_id === "t1");
		expect(turn1?.end).toBe(T0 + 6000);
		expect(model.bars.find((b) => b.event.span_id === "s")?.estimated).toBe(false);
		expect(model.markers).toEqual([
			{ at: T0 + 9000, kind: "compaction", event: expect.anything() },
		]);
		expect(model.cost).toEqual([
			{ at: T0 + 1000, value: 0.5 },
			{ at: T0 + 6000, value: 0.75 },
		]);
		expect(model.context).toEqual([
			{ at: T0 + 1000, value: 1000 },
			{ at: T0 + 6000, value: 2000 },
		]);
	});

	test("an open-ended span stops at the next event or after the idle cap", () => {
		const model = timelineModel([ev("tool", "a", 0), ev("prompt", "p", 3600)]);
		const tool = model.bars.find((b) => b.event.span_id === "a");
		expect(tool?.end - (tool?.start ?? 0)).toBe(60_000);
	});
});

describe("summarizeRange", () => {
	test("counts what starts inside the range, in either drag direction", () => {
		const model = timelineModel([
			ev("prompt", "p", 0),
			ev("turn", "t1", 1, { cost_usd: 0.5 }),
			ev("tool", "a", 2, { tool_name: "Bash", parent_span_id: "t1", status: "error" }),
			ev("turn", "t2", 30, { cost_usd: 0.25 }),
		]);
		const early = summarizeRange(model, T0 + 10_000, T0);
		expect(early).toEqual({
			prompts: 1,
			turns: 1,
			tools: 1,
			failed: 1,
			subagents: 0,
			costUsd: 0.5,
		});
		expect(summarizeRange(model, T0 + 20_000, T0 + 40_000).turns).toBe(1);
	});
});

describe("compressedAxis on long sessions", () => {
	test("places times the same as a plain scan would, gaps and edges included", () => {
		const intervals = Array.from({ length: 400 }, (_, i): [number, number] => {
			const start = i * 1000 + (i > 200 ? 5_000_000 : 0);
			return [start, start + (i % 3 === 0 ? 0 : 400)];
		});
		const axis = compressedAxis(intervals, { gapThresholdMs: 300_000, gapWidthMs: 60_000 });
		let last = Number.NEGATIVE_INFINITY;
		for (const [start, end] of intervals) {
			for (const t of [start, end]) {
				expect(axis.toX(t)).toBeGreaterThanOrEqual(last);
				expect(axis.fromX(axis.toX(t))).toBeCloseTo(t, 3);
				last = axis.toX(t);
			}
		}
		expect(last).toBe(axis.total);
	});

	test("60,000 bars are placed in well under a second", () => {
		const intervals = Array.from({ length: 60_000 }, (_, i): [number, number] => [
			i * 10_000,
			i * 10_000 + 4000,
		]);
		const axis = compressedAxis(intervals, { gapThresholdMs: 300_000, gapWidthMs: 60_000 });
		const started = performance.now();
		for (const [start, end] of intervals) axis.toX(start) + axis.toX(end);
		expect(performance.now() - started).toBeLessThan(500);
	});
});
