import { describe, expect, test } from "bun:test";
import type { SessionEvent } from "@husk/contracts";
import {
	type ChatItem,
	buildConversation,
	findMatches,
	locateSpan,
	maxParallel,
	minimapMarks,
} from "./conversation";

let clock = Date.parse("2026-12-01T10:00:00Z");

function ev(kind: string, id: string, over: Partial<SessionEvent> = {}): SessionEvent {
	clock += 1000;
	return {
		span_id: id,
		parent_span_id: null,
		kind,
		name: kind,
		tool_name: null,
		status: "ok",
		started_at: new Date(clock).toISOString(),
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

function wait(ms: number) {
	clock += ms;
}

function shape(items: ChatItem[]): string[] {
	return items.map((i) => (i.type === "tools" ? `tools:${i.events.length}` : i.type));
}

describe("buildConversation", () => {
	test("splits on prompts, folds tool runs and keeps replies in order", () => {
		clock = Date.parse("2026-12-01T10:00:00Z");
		const events = [
			ev("prompt", "p1", { text: "fix it" }),
			ev("turn", "t1", { cost_usd: 0.25, input_tokens: 10, cache_read_tokens: 90 }),
			ev("tool", "a", { parent_span_id: "t1", tool_name: "Bash" }),
			ev("tool", "b", { parent_span_id: "t1", tool_name: "Read", status: "error" }),
			ev("turn", "t2", { cost_usd: 0.5 }),
			ev("reply", "r1", { parent_span_id: "t2", text: "Looking" }),
			ev("tool", "c", { parent_span_id: "t2", tool_name: "Edit" }),
			ev("reply", "r2", { parent_span_id: "t2", text: "Done" }),
			ev("prompt", "p2", { text: "thanks" }),
			ev("turn", "t3", { cost_usd: 0.1 }),
			ev("reply", "r3", { parent_span_id: "t3", text: "np" }),
		];
		const [first, second] = buildConversation(events);
		expect(first?.prompt?.text).toBe("fix it");
		expect(shape(first?.items ?? [])).toEqual(["tools:2", "reply", "tools:1", "reply"]);
		expect(first?.stats).toMatchObject({
			turns: 2,
			tools: 3,
			errors: 1,
			costUsd: 0.75,
			contextPeak: 100,
		});
		expect(first?.stats.durationMs).toBe(7000);
		expect(second?.prompt?.text).toBe("thanks");
		expect(shape(second?.items ?? [])).toEqual(["reply"]);
	});

	test("work before the first prompt goes in an exchange without a prompt", () => {
		clock = Date.parse("2026-12-01T10:00:00Z");
		const [only] = buildConversation([ev("turn", "t"), ev("reply", "r", { parent_span_id: "t" })]);
		expect(only?.prompt).toBeNull();
		expect(shape(only?.items ?? [])).toEqual(["reply"]);
	});

	test("subagent work nests under the subagent and counts toward the exchange cost", () => {
		clock = Date.parse("2026-12-01T10:00:00Z");
		const events = [
			ev("prompt", "p"),
			ev("turn", "t1", { cost_usd: 1 }),
			ev("subagent", "sa", { parent_span_id: "t1", name: "subagent/Explore", text: "look around" }),
			ev("turn", "st1", { parent_span_id: "sa", cost_usd: 0.2 }),
			ev("tool", "st1a", { parent_span_id: "st1", tool_name: "Grep" }),
			ev("reply", "st1r", { parent_span_id: "st1", text: "found it" }),
			ev("reply", "r", { parent_span_id: "t1", text: "the subagent found it" }),
		];
		const [ex] = buildConversation(events);
		expect(shape(ex?.items ?? [])).toEqual(["subagent", "reply"]);
		const sub = ex?.items[0];
		if (sub?.type !== "subagent") throw new Error("expected a subagent item");
		expect(shape(sub.children)).toEqual(["tools:1", "reply"]);
		expect(sub.stats).toMatchObject({ turns: 1, tools: 1, costUsd: 0.2 });
		expect(ex?.stats).toMatchObject({ turns: 2, tools: 1, costUsd: 1.2 });
	});

	test("idle gaps over five minutes become gap items; compactions stay in line", () => {
		clock = Date.parse("2026-12-01T10:00:00Z");
		const p = ev("prompt", "p");
		const t = ev("turn", "t");
		const r1 = ev("reply", "r1", { parent_span_id: "t" });
		wait(20 * 60_000);
		const c = ev("compaction", "c", { text: "summary" });
		const r2 = ev("reply", "r2", { parent_span_id: "t" });
		const [ex] = buildConversation([p, t, r1, c, r2]);
		expect(shape(ex?.items ?? [])).toEqual(["reply", "gap", "compaction", "reply"]);
		const gap = ex?.items[1];
		expect(gap?.type === "gap" && gap.ms).toBe(20 * 60_000 + 1000);
	});

	test("a gap before a prompt is kept on the exchange", () => {
		clock = Date.parse("2026-12-01T10:00:00Z");
		const a = ev("prompt", "p1");
		wait(10 * 60_000);
		const b = ev("prompt", "p2");
		const [, second] = buildConversation([a, b]);
		expect(second?.gapBeforeMs).toBe(10 * 60_000 + 1000);
	});
});

describe("findMatches", () => {
	test("finds prompts, replies and tool inputs, case-insensitively, in order", () => {
		clock = Date.parse("2026-12-01T10:00:00Z");
		const exchanges = buildConversation([
			ev("prompt", "p", { text: "Deploy the API" }),
			ev("turn", "t"),
			ev("tool", "x", { parent_span_id: "t", tool_name: "Bash", input_preview: "curl api/health" }),
			ev("reply", "r", { parent_span_id: "t", text: "The API is up" }),
		]);
		expect(findMatches(exchanges, "api")).toEqual([
			{ spanId: "p", containers: [] },
			{ spanId: "x", containers: ["x"] },
			{ spanId: "r", containers: [] },
		]);
		expect(findMatches(exchanges, "  ")).toEqual([]);
	});
});

describe("locateSpan", () => {
	test("finds a tool inside its fold, and resolves a turn to the first row it produced", () => {
		clock = Date.parse("2026-12-01T10:00:00Z");
		const exchanges = buildConversation([
			ev("prompt", "p", { text: "Go" }),
			ev("turn", "t"),
			ev("tool", "x", { parent_span_id: "t", tool_name: "Bash" }),
			ev("reply", "r", { parent_span_id: "t", text: "Done" }),
		]);
		expect(locateSpan(exchanges, "x")).toEqual({ spanId: "x", containers: ["x"] });
		expect(locateSpan(exchanges, "t")).toEqual({ spanId: "x", containers: ["x"] });
		expect(locateSpan(exchanges, "missing")).toBeNull();
	});
});

describe("minimapMarks", () => {
	test("one slot per row in reading order, failed tools also get an error marker", () => {
		clock = Date.parse("2026-12-01T10:00:00Z");
		const exchanges = buildConversation([
			ev("prompt", "p", { text: "Go" }),
			ev("turn", "t"),
			ev("tool", "x", { parent_span_id: "t", tool_name: "Read" }),
			ev("tool", "y", { parent_span_id: "t", tool_name: "Bash", status: "error" }),
			ev("reply", "r", { parent_span_id: "t", text: "Done" }),
		]);
		const { marks, slots } = minimapMarks(exchanges);
		expect(slots).toBe(4);
		expect(marks.map((m) => [m.index, m.lane, m.kind])).toEqual([
			[0, "message", "prompt"],
			[1, "tool", "read"],
			[2, "tool", "exec"],
			[2, "marker", "error"],
			[3, "message", "reply"],
		]);
	});
});

describe("reply turns", () => {
	test("a reply carries the turn that produced it", () => {
		const [only] = buildConversation([
			ev("prompt", "p"),
			ev("turn", "t", { model: "claude-opus-5-5", output_tokens: 300 }),
			ev("reply", "r", { parent_span_id: "t" }),
		]);
		const reply = only?.items.find((i) => i.type === "reply");
		expect(reply?.type === "reply" ? reply.turn?.span_id : null).toBe("t");
	});
});

describe("maxParallel", () => {
	const at = (s: number, e: number, id: string) =>
		ev("tool", id, {
			started_at: new Date(Date.UTC(2026, 11, 1, 10, 0, s)).toISOString(),
			ended_at: new Date(Date.UTC(2026, 11, 1, 10, 0, e)).toISOString(),
		});
	test("counts overlapping calls, back-to-back calls do not overlap", () => {
		expect(maxParallel([at(0, 5, "a"), at(1, 4, "b"), at(2, 3, "c")])).toBe(3);
		expect(maxParallel([at(0, 2, "a"), at(2, 4, "b")])).toBe(1);
		expect(maxParallel([])).toBe(0);
	});
});
