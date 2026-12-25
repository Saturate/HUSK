import { describe, expect, test } from "bun:test";
import {
	contextWindow,
	formatAgo,
	formatElapsed,
	groupSessions,
	isWorking,
	rangeStart,
	sessionDurationMs,
} from "./sessions";

const NOW = new Date(2026, 11, 8, 15, 30);

describe("rangeStart", () => {
	test("today starts at local midnight; 7d and 30d count back from now; all has no start", () => {
		expect(rangeStart("today", NOW)).toBe(new Date(2026, 11, 8).toISOString());
		expect(rangeStart("7d", NOW)).toBe(new Date(NOW.getTime() - 7 * 86_400_000).toISOString());
		expect(rangeStart("30d", NOW)).toBe(new Date(NOW.getTime() - 30 * 86_400_000).toISOString());
		expect(rangeStart("all", NOW)).toBeUndefined();
	});
});

describe("sessionDurationMs", () => {
	test("runs to the end, or to the last activity while still open", () => {
		expect(
			sessionDurationMs({
				started_at: "2026-12-08T10:00:00.000Z",
				ended_at: "2026-12-08T11:30:00.000Z",
				last_activity_at: "2026-12-08T11:00:00.000Z",
			}),
		).toBe(90 * 60_000);
		expect(
			sessionDurationMs({
				started_at: "2026-12-08T10:00:00.000Z",
				ended_at: null,
				last_activity_at: "2026-12-08T10:12:00.000Z",
			}),
		).toBe(12 * 60_000);
	});
});

describe("formatElapsed", () => {
	test("picks the two largest units", () => {
		expect(formatElapsed(42_000)).toBe("42s");
		expect(formatElapsed(12 * 60_000 + 5_000)).toBe("12m");
		expect(formatElapsed(65 * 60_000)).toBe("1h 05m");
		expect(formatElapsed(51 * 3_600_000)).toBe("2d 3h");
		expect(formatElapsed(0)).toBe("0s");
	});
});

describe("groupSessions", () => {
	const rows = [
		{
			id: "a",
			agent_type: "codex",
			project: "x",
			started_at: "2026-12-08T10:00:00Z",
			total_cost_usd: 1,
		},
		{
			id: "b",
			agent_type: "claude-code",
			project: "y",
			started_at: "2026-12-08T09:00:00Z",
			total_cost_usd: 2,
		},
		{
			id: "c",
			agent_type: "codex",
			project: null,
			started_at: "2026-12-07T09:00:00Z",
			total_cost_usd: 0.5,
		},
	];

	test("none keeps one group with every row", () => {
		expect(groupSessions(rows, "none").map((g) => g.rows.map((r) => r.id))).toEqual([
			["a", "b", "c"],
		]);
	});

	test("groups keep the list order and sum cost", () => {
		const byAgent = groupSessions(rows, "agent");
		expect(byAgent.map((g) => [g.key, g.rows.map((r) => r.id), g.cost])).toEqual([
			["codex", ["a", "c"], 1.5],
			["claude-code", ["b"], 2],
		]);
		expect(groupSessions(rows, "project").map((g) => g.key)).toEqual(["x", "y", "(no project)"]);
	});

	test("day groups use the local calendar day", () => {
		const keys = groupSessions(rows, "day").map((g) => g.key);
		expect(keys).toEqual([
			...new Set(rows.map((r) => new Date(r.started_at).toLocaleDateString("en-CA"))),
		]);
	});
});

describe("isWorking", () => {
	const now = Date.parse("2026-12-08T12:00:00Z");
	test("only an open session with activity in the last two minutes", () => {
		expect(isWorking({ status: "active", last_activity_at: "2026-12-08T11:59:00Z" }, now)).toBe(
			true,
		);
		expect(isWorking({ status: "active", last_activity_at: "2026-12-08T11:50:00Z" }, now)).toBe(
			false,
		);
		expect(isWorking({ status: "ended", last_activity_at: "2026-12-08T11:59:30Z" }, now)).toBe(
			false,
		);
	});
});

describe("contextWindow", () => {
	test("1M for [1m] models or past 200K, else 200K", () => {
		expect(contextWindow("claude-opus-5-5[1m]", 10)).toBe(1_000_000);
		expect(contextWindow("claude-opus-5-5", 250_000)).toBe(1_000_000);
		expect(contextWindow(null, 150_000)).toBe(200_000);
	});
});

describe("short and negative durations", () => {
	test("under a second shows milliseconds, and clock skew never shows a negative time", () => {
		expect(formatElapsed(340)).toBe("340ms");
		expect(formatElapsed(0)).toBe("0s");
		expect(formatElapsed(-400)).toBe("0s");
		expect(formatAgo(-400)).toBe("0s ago");
		expect(formatAgo(340)).toBe("0s ago");
		expect(formatAgo(61_000)).toBe("1m ago");
	});
});
