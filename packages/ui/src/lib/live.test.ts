import { describe, expect, test } from "bun:test";
import { boardHeadline, byOldestWait, stopwatch, waitTint } from "./live";

describe("stopwatch", () => {
	test("mm:ss under an hour, h:mm:ss after", () => {
		expect(stopwatch(0)).toBe("00:00");
		expect(stopwatch(252_000)).toBe("04:12");
		expect(stopwatch(3_723_000)).toBe("1:02:03");
	});
	test("negative clock skew shows zero", () => {
		expect(stopwatch(-5000)).toBe("00:00");
	});
});

describe("waitTint", () => {
	test("amber until 10 minutes, vermillion from 20, blended between", () => {
		expect(waitTint(5 * 60_000)).toBe("#e69f00");
		expect(waitTint(25 * 60_000)).toBe("#d55e00");
		expect(waitTint(15 * 60_000)).toBe("#de7f00");
	});
});

describe("boardHeadline", () => {
	test("waiting agents win, then working, then quiet", () => {
		expect(boardHeadline({ needs_you: 3, working: 2 })).toEqual({
			count: 3,
			text: "agents need you",
		});
		expect(boardHeadline({ needs_you: 1, working: 0 })).toEqual({
			count: 1,
			text: "agent needs you",
		});
		expect(boardHeadline({ needs_you: 0, working: 2 })).toEqual({
			count: null,
			text: "All clear. 2 working.",
		});
		expect(boardHeadline({ needs_you: 0, working: 0 })).toEqual({
			count: null,
			text: "All quiet.",
		});
	});
});

describe("byOldestWait", () => {
	test("the agent that has waited longest comes first", () => {
		const rows = [
			{ id: "new", last_activity_at: "2026-12-08T12:00:00Z" },
			{ id: "old", last_activity_at: "2026-12-08T11:00:00Z" },
		];
		expect([...rows].sort(byOldestWait).map((r) => r.id)).toEqual(["old", "new"]);
	});
});
