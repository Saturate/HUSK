import { describe, expect, test } from "bun:test";
import { formatCost, formatTokens } from "./format";

describe("formatCost", () => {
	test("cents for small amounts, thousands grouped", () => {
		expect(formatCost(0)).toBe("$0.00");
		expect(formatCost(0.004)).toBe("$0.0040");
		expect(formatCost(12.5)).toBe("$12.50");
		expect(formatCost(10212.2)).toBe("$10,212.20");
	});
});

describe("formatTokens", () => {
	test("K, M and B", () => {
		expect(formatTokens(950)).toBe("950");
		expect(formatTokens(51_100)).toBe("51.1K");
		expect(formatTokens(47_900_000)).toBe("47.9M");
		expect(formatTokens(14_809_400_000)).toBe("14.8B");
	});
});
