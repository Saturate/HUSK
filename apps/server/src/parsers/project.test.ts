import { describe, expect, test } from "bun:test";
import { projectName } from "./project.js";

describe("projectName", () => {
	test("prefers the git remote", () => {
		expect(projectName({ cwd: "/Users/me/code/app", git_remote: "me/app" })).toBe("me/app");
	});

	test("falls back to the folder name when there is no remote", () => {
		expect(projectName({ cwd: "/Users/me/code/scratch/" })).toBe("scratch");
		expect(projectName({ cwd: "C:\\work\\tool", git_remote: null })).toBe("tool");
	});

	test("is null without a remote or a usable folder", () => {
		expect(projectName(null)).toBeNull();
		expect(projectName({ cwd: "/" })).toBeNull();
		expect(projectName({ git_remote: "" })).toBeNull();
	});
});
