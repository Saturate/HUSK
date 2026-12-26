import { describe, expect, test } from "bun:test";
import { deriveLiveState } from "./live-state.js";

const NOW = Date.parse("2026-12-08T12:00:00Z");
const ago = (sec: number) => new Date(NOW - sec * 1000).toISOString();

describe("deriveLiveState", () => {
	test("an ended session is done", () => {
		expect(deriveLiveState({ status: "ended", latest: { kind: "tool", at: ago(5) } }, NOW)).toBe(
			"done",
		);
	});

	test("a reply that ended the turn waits for the user", () => {
		expect(deriveLiveState({ status: "active", latest: { kind: "reply", at: ago(60) } }, NOW)).toBe(
			"needs_you",
		);
	});

	test("a fresh reply is still working, since a tool call may follow within seconds", () => {
		expect(deriveLiveState({ status: "active", latest: { kind: "reply", at: ago(3) } }, NOW)).toBe(
			"working",
		);
	});

	test("a permission request needs the user at once", () => {
		expect(
			deriveLiveState({ status: "active", latest: { kind: "permission", at: ago(1) } }, NOW),
		).toBe("needs_you");
	});

	test("other recent activity is working; quiet sessions go idle, then done", () => {
		expect(deriveLiveState({ status: "active", latest: { kind: "tool", at: ago(30) } }, NOW)).toBe(
			"working",
		);
		expect(deriveLiveState({ status: "active", latest: { kind: "tool", at: ago(600) } }, NOW)).toBe(
			"idle",
		);
		expect(
			deriveLiveState({ status: "active", latest: { kind: "reply", at: ago(3600) } }, NOW),
		).toBe("done");
		expect(deriveLiveState({ status: "active", latest: null }, NOW)).toBe("done");
	});
});
