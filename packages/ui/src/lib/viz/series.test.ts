import { describe, expect, test } from "bun:test";
import { daysBetween, orderKeys, pivotDaily } from "./series";

describe("daysBetween", () => {
	test("lists every calendar day, inclusive", () => {
		expect(daysBetween("2026-11-29", "2026-12-02")).toEqual([
			"2026-11-29",
			"2026-11-30",
			"2026-12-01",
			"2026-12-02",
		]);
	});
});

describe("pivotDaily", () => {
	const rows = [
		{ date: "2026-12-01", key: "claude-code", value: 2 },
		{ date: "2026-12-01", key: "codex", value: 1 },
		{ date: "2026-12-03", key: "codex", value: 4 },
	];

	test("keeps days without data as zeros, so gaps stay visible", () => {
		const days = pivotDaily(rows, daysBetween("2026-12-01", "2026-12-04"), [
			"claude-code",
			"codex",
		]);
		expect(days.map((d) => d.date)).toEqual([
			"2026-12-01",
			"2026-12-02",
			"2026-12-03",
			"2026-12-04",
		]);
		expect(days[1]?.values).toEqual({ "claude-code": 0, codex: 0 });
		expect(days[2]?.total).toBe(4);
	});
});

describe("orderKeys", () => {
	test("known agents keep their fixed order; others follow by total, largest first", () => {
		const totals = { codex: 5, "claude-code": 1, mystery: 9, other: 2 };
		expect(orderKeys(totals, ["claude-code", "codex", "opencode", "pi"])).toEqual([
			"claude-code",
			"codex",
			"mystery",
			"other",
		]);
	});
});
