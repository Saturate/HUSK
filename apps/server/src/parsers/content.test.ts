import { describe, expect, test } from "bun:test";
import { titleFromPrompt } from "./content.js";

describe("titleFromPrompt", () => {
	test("uses the first line of what the user typed", () => {
		expect(titleFromPrompt("\nfix the login test\nit flakes")).toBe("fix the login test");
	});

	test("text the harness sent does not title a session", () => {
		expect(titleFromPrompt("# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>")).toBeNull();
		expect(titleFromPrompt("<task-notification>\n<task-id>x</task-id>")).toBeNull();
		expect(
			titleFromPrompt("<command-name>/clear</command-name>\n<command-args></command-args>"),
		).toBeNull();
	});

	test("a slash command with arguments titles the session as it was typed", () => {
		expect(
			titleFromPrompt(
				"<command-message>pr-review</command-message>\n<command-name>/pr-review</command-name>\n<command-args>pull/41</command-args>",
			),
		).toBe("/pr-review pull/41");
	});
});
