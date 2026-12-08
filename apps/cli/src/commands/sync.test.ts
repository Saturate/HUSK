import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeRemote, projectForClaudeDir } from "./sync.js";

describe("normalizeRemote", () => {
	test("matches the collector's project names", () => {
		expect(normalizeRemote("git@github.com:Saturate/HUSK.git")).toBe("Saturate/HUSK");
		expect(normalizeRemote("https://github.com/Saturate/HUSK")).toBe("Saturate/HUSK");
		expect(normalizeRemote("git@ssh.dev.azure.com:v3/org/My%20Project/repo")).toBe(
			"org/My Project/repo",
		);
		expect(normalizeRemote("")).toBeNull();
	});
});

describe("projectForClaudeDir", () => {
	function claudeProject(cwd: string): string {
		const dir = mkdtempSync(join(tmpdir(), "husk-sync-"));
		writeFileSync(
			join(dir, "session.jsonl"),
			`${JSON.stringify({ type: "summary" })}\n${JSON.stringify({ type: "user", cwd })}\n`,
		);
		return dir;
	}

	test("uses the git remote of the directory the sessions ran in", () => {
		const repo = mkdtempSync(join(tmpdir(), "husk-repo-"));
		execFileSync("git", ["init", "-q", repo]);
		execFileSync("git", ["-C", repo, "remote", "add", "origin", "git@github.com:me/my-app.git"]);
		expect(projectForClaudeDir(claudeProject(repo))).toBe("me/my-app");
	});

	test("falls back to the folder name outside a repository", () => {
		const plain = join(mkdtempSync(join(tmpdir(), "husk-plain-")), "notes-folder");
		mkdirSync(plain);
		expect(projectForClaudeDir(claudeProject(plain))).toBe("notes-folder");
	});

	test("is null when no session recorded a directory", () => {
		expect(projectForClaudeDir(mkdtempSync(join(tmpdir(), "husk-empty-")))).toBeNull();
	});
});
