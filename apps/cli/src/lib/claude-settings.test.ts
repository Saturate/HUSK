import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeSettings } from "./claude-settings.js";

/** A stand-in collector that echoes its arguments inside the plan JSON. */
function fakeCollector(): string {
	const dir = mkdtempSync(join(tmpdir(), "husk-fake-collector-"));
	const bin = join(dir, "husk-collector");
	writeFileSync(
		bin,
		`#!/bin/sh
printf '{"changes":["%s"],"other_endpoint":null,"short_retention":30,"path":"/x/settings.json","applied":false,"backup":null}' "$*"
`,
	);
	chmodSync(bin, 0o755);
	return bin;
}

describe("claudeSettings", () => {
	test("passes the user's choices to husk-collector and parses its plan", () => {
		const plan = claudeSettings(
			{ replaceEndpoint: true, keepTranscripts: true },
			true,
			fakeCollector(),
		);
		expect(plan.changes).toEqual(["claude-settings --apply --replace-endpoint --keep-transcripts"]);
		expect(plan.short_retention).toBe(30);
	});

	test("asks without applying by default", () => {
		const plan = claudeSettings({ replaceEndpoint: false, keepTranscripts: false }, false, fakeCollector());
		expect(plan.changes).toEqual(["claude-settings"]);
	});
});
