import { describe, expect, test } from "bun:test";
import { pageWidth } from "./layout";

describe("pageWidth", () => {
	test("session views fill the window, data pages are wide, the rest narrow", () => {
		expect(pageWidth("/tracing/abc")).toBe("bleed");
		expect(pageWidth("/tracing")).toBe("wide");
		expect(pageWidth("/dashboard")).toBe("wide");
		expect(pageWidth("/settings")).toBe("narrow");
	});
});
