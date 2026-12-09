import { describe, expect, test } from "bun:test";
import { toolCategory } from "./tool-category";

describe("toolCategory", () => {
	test("maps each agent's tool names, ignoring case, and puts MCP and unknown tools in other", () => {
		expect(toolCategory("Read")).toBe("read");
		expect(toolCategory("grep")).toBe("read");
		expect(toolCategory("Edit")).toBe("write");
		expect(toolCategory("apply_patch")).toBe("write");
		expect(toolCategory("Bash")).toBe("exec");
		expect(toolCategory("exec_command")).toBe("exec");
		expect(toolCategory("mcp__github__get_pr")).toBe("other");
		expect(toolCategory(null)).toBe("other");
	});
});
