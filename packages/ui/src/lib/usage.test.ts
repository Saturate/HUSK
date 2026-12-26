import { describe, expect, test } from "bun:test";
import type { RateLimit } from "@husk/contracts";
import { usageSummary, withLatest } from "./usage";

const H = 3_600_000;
const RESET = Date.parse("2026-12-02T15:00:00Z");

function s(at: number, used: number, resetsAt: number | null = RESET): RateLimit {
	return {
		agent: "codex",
		window: "five_hour",
		used_percent: used,
		resets_at: resetsAt === null ? null : new Date(resetsAt).toISOString(),
		used_usd: null,
		limit_usd: null,
		observed_at: new Date(at).toISOString(),
	};
}

describe("usageSummary", () => {
	test("burn rate from the last hour of the current window and the time it would hit 100%", () => {
		const t = RESET - 3 * H;
		const summary = usageSummary([s(t - H, 20), s(t - 0.5 * H, 30), s(t, 40)], t + 60_000);
		expect(summary?.usedPercent).toBe(40);
		expect(summary?.leftPercent).toBe(60);
		expect(summary?.burnPerHour).toBeCloseTo(20, 5);
		expect(summary?.projectedLimitAt).toBe(t + 3 * H);
		expect(summary?.hitsBeforeReset).toBe(false);
		expect(summary?.resetsInMs).toBe(3 * H - 60_000);
		expect(summary?.stale).toBe(false);
	});

	test("one sample falls back to the average since the window opened", () => {
		const t = RESET - 4 * H;
		const summary = usageSummary([s(t, 50)], t);
		expect(summary?.burnPerHour).toBeCloseTo(50, 5);
		expect(summary?.hitsBeforeReset).toBe(true);
		expect(summary?.projectedLimitAt).toBe(t + H);
	});

	test("samples from an earlier window are ignored", () => {
		const t = RESET - 2 * H;
		const summary = usageSummary(
			[s(t - 4 * H, 90, RESET - 5 * H), s(t - 0.5 * H, 10), s(t, 20)],
			t,
		);
		expect(summary?.burnPerHour).toBeCloseTo(20, 5);
	});

	test("an old sample is marked as an estimate; a passed reset means the window started over", () => {
		const t = RESET - H;
		expect(usageSummary([s(t, 30)], t + 20 * 60_000)?.stale).toBe(true);
		const after = usageSummary([s(t, 30)], RESET + 60_000);
		expect(after).toMatchObject({
			usedPercent: 0,
			leftPercent: 100,
			windowReset: true,
			burnPerHour: null,
		});
	});

	test("no samples gives nothing", () => {
		expect(usageSummary([], Date.now())).toBeNull();
	});
});

describe("withLatest", () => {
	const at = (min: number, used_percent: number): RateLimit => ({
		agent: "codex",
		window: "seven_day",
		used_percent,
		resets_at: null,
		used_usd: null,
		limit_usd: null,
		observed_at: new Date(Date.UTC(2026, 11, 1, 0, min)).toISOString(),
	});

	test("a limit newer than the history becomes its last sample", () => {
		expect(withLatest([at(0, 10)], at(5, 90)).map((r) => r.used_percent)).toEqual([10, 90]);
	});

	test("a limit already in the history is not repeated", () => {
		expect(withLatest([at(0, 10), at(5, 90)], at(5, 90))).toHaveLength(2);
	});
});
