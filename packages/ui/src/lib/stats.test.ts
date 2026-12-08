import { describe, expect, test } from "bun:test";
import type { DailyBreakdownRow } from "@husk/contracts";
import { change, shares, splitPeriods, totals } from "./stats";

function row(
	date: string,
	cost: number,
	extra: Partial<DailyBreakdownRow> = {},
): DailyBreakdownRow {
	return {
		date,
		key: "claude-code",
		cost_usd: cost,
		sessions: 1,
		input_tokens: 10,
		output_tokens: 20,
		cache_read_tokens: 900,
		cache_create_tokens: 90,
		...extra,
	};
}

describe("totals", () => {
	test("sums every measure and the share of prompt tokens served from cache", () => {
		const t = totals([row("2026-12-01", 1), row("2026-12-02", 2, { key: "codex" })]);
		expect(t).toEqual({
			cost: 3,
			sessions: 2,
			input: 20,
			output: 40,
			cacheRead: 1800,
			cacheWrite: 180,
			cacheHitRate: 1800 / (1800 + 20 + 180),
		});
		expect(totals([]).cacheHitRate).toBe(0);
	});
});

describe("splitPeriods", () => {
	test("rows before the range start belong to the previous period", () => {
		const { current, previous } = splitPeriods(
			[row("2026-11-25", 5), row("2026-12-01", 1), row("2026-12-02", 2)],
			"2026-12-01",
		);
		expect(current.map((r) => r.date)).toEqual(["2026-12-01", "2026-12-02"]);
		expect(previous.map((r) => r.date)).toEqual(["2026-11-25"]);
	});
});

describe("change", () => {
	test("relative change, or null when there is nothing to compare with", () => {
		expect(change(150, 100)).toBeCloseTo(0.5);
		expect(change(50, 100)).toBeCloseTo(-0.5);
		expect(change(10, 0)).toBeNull();
	});
});

describe("shares", () => {
	test("largest first with each item's share of the total", () => {
		expect(
			shares(
				[
					{ k: "a", v: 1 },
					{ k: "b", v: 3 },
				],
				(i) => i.v,
			),
		).toEqual([
			{ item: { k: "b", v: 3 }, value: 3, share: 0.75 },
			{ item: { k: "a", v: 1 }, value: 1, share: 0.25 },
		]);
		expect(shares([{ v: 0 }], (i) => i.v)[0]?.share).toBe(0);
	});
});
