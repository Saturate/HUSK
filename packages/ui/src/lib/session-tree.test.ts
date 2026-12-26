import { describe, expect, test } from "bun:test";
import type { SessionEvent } from "@husk/contracts";
import { type TreeNode, buildSessionTree, subtreeCost } from "./session-tree";

function ev(kind: string, id: string, parent: string | null = null, cost = 0): SessionEvent {
	return {
		span_id: id,
		parent_span_id: parent,
		kind,
		name: kind,
		tool_name: null,
		status: "ok",
		started_at: "2026-12-01T10:00:00Z",
		ended_at: null,
		duration_ms: null,
		model: null,
		input_tokens: null,
		output_tokens: null,
		cache_read_tokens: null,
		cache_create_tokens: null,
		cost_usd: cost,
		exit_code: null,
		linked_trace_id: null,
		text: null,
		input_preview: null,
		has_output: false,
	};
}

function ids(nodes: TreeNode[]): unknown[] {
	return nodes.map((n) =>
		n.children.length ? [n.event.span_id, ids(n.children)] : n.event.span_id,
	);
}

describe("buildSessionTree", () => {
	test("turns without a parent go under the prompt before them", () => {
		const tree = buildSessionTree([
			ev("turn", "t0", null, 0.1),
			ev("prompt", "p1"),
			ev("turn", "t1", null, 1),
			ev("tool", "a", "t1"),
			ev("subagent", "s", "t1"),
			ev("turn", "st", "s", 0.5),
			ev("prompt", "p2"),
			ev("turn", "t2", null, 2),
		]);
		expect(ids(tree)).toEqual(["t0", ["p1", [["t1", ["a", ["s", ["st"]]]]]], ["p2", ["t2"]]]);
		expect(tree[1] && subtreeCost(tree[1])).toBe(1.5);
	});
});
