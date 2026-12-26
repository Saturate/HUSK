import { describe, expect, test } from "bun:test";
import { isHarnessText, promptLine } from "./prompt-text";

const notification =
	'<task-notification>\n<task-id>a1</task-id>\n<summary>Background command "Build" completed</summary>\n</task-notification>';

describe("promptLine", () => {
	test("a task notification reads as its summary", () => {
		expect(promptLine(notification)).toBe('Background command "Build" completed');
	});

	test("a notification cut off before its summary still gets a readable line", () => {
		expect(promptLine("<task-notification>\n<task-id>a1")).toBe("Background task update");
	});

	test("a slash command reads as it was typed", () => {
		expect(
			promptLine("<command-name>/gates</command-name>\n<command-args>fast</command-args>"),
		).toBe("/gates fast");
	});

	test("a typed prompt is its first non-empty line", () => {
		expect(promptLine("\n  fix it\nplease")).toBe("fix it");
		expect(promptLine(null)).toBe("");
	});
});

describe("isHarnessText", () => {
	test("tells harness text from typed text, pasted markup included", () => {
		expect(isHarnessText(notification)).toBe(true);
		expect(isHarnessText("# AGENTS.md instructions\n")).toBe(true);
		expect(isHarnessText("<div>why is this misaligned?</div>")).toBe(false);
	});
});
