import { describe, expect, test } from "bun:test";
import { isDashboardRange } from "./range";

describe("isDashboardRange", () => {
	test("accepts the offered ranges and no inherited object keys", () => {
		expect(isDashboardRange("30d")).toBe(true);
		expect(isDashboardRange("constructor")).toBe(false);
		expect(isDashboardRange("toString")).toBe(false);
		expect(isDashboardRange(null)).toBe(false);
	});
});
