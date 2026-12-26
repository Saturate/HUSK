import { beforeEach, describe, expect, test } from "bun:test";
import {
	delegatedRuns,
	launchesCodex,
	recordCodexLaunch,
	recordCodexRun,
	sessionOrigin,
} from "./codex-runs.js";
import { createApiKey, createUser } from "./db.js";
import { SqliteTelemetryProvider } from "./telemetry-sqlite.js";
import { createTestApp } from "./test-helpers.js";

describe("launchesCodex", () => {
	test.each([
		'codex exec -s read-only "Review this"',
		"cd ~/x && timeout 1200 codex exec --sandbox read-only -C . 'go'",
		"cat > brief.md <<'EOF'\nGoal: fix it\nEOF\nnohup codex exec \"$(cat brief.md)\" > out.log &",
		'node "/p/codex/1.0.6/scripts/codex-companion.mjs" task "fix it" --background',
	])("yes: %s", (command) => expect(launchesCodex(command)).toBe(true));

	test.each([
		"codex exec --help 2>&1 | head",
		'until ! pgrep -f "codex exec -s danger" >/dev/null; do sleep 60; done',
		"pkill -f 'codex exec --ephemeral'; sleep 1",
		'node "/p/codex-companion.mjs" status',
		"cat ~/.codex/config.toml",
		"cat > notes.md <<EOF\nrun codex exec later\nEOF",
	])("no: %s", (command) => expect(launchesCodex(command)).toBe(false));
});

describe("linking runs to the session that started them", () => {
	let telemetry: SqliteTelemetryProvider;
	let mine: string;
	let theirs: string;
	const at = (s: number) => new Date(Date.UTC(2026, 11, 12, 10, 0, s)).toISOString();

	const keyFor = (name: string) =>
		createApiKey({
			userId: createUser(name, "x"),
			label: name,
			keyHash: name,
			keyPrefix: name,
			expiresAt: null,
		});

	async function addTrace(traceId: string, apiKeyId: string, startedAt: string) {
		await telemetry.ensureTrace({
			traceId,
			apiKeyId,
			project: null,
			gitBranch: null,
			agentType: "x",
			startedAt,
		});
	}
	async function launch(traceId: string, spanId: string, second: number, apiKeyId = mine) {
		await addTrace(traceId, apiKeyId, at(second));
		recordCodexLaunch({ apiKeyId, traceId, spanId, startedAt: at(second) });
	}
	async function run(traceId: string, second: number) {
		await addTrace(traceId, mine, at(second));
		recordCodexRun({ apiKeyId: mine, traceId, startedAt: at(second) });
	}

	beforeEach(() => {
		createTestApp();
		telemetry = new SqliteTelemetryProvider();
		mine = keyFor("me");
		theirs = keyFor("them");
	});

	test("a run belongs to the latest launch before it, seen from both sides", async () => {
		await launch("claude", "first", 0);
		await launch("claude", "second", 30);
		await run("codex-1", 3);
		await run("codex-2", 33);
		expect(await sessionOrigin(telemetry, "codex-2")).toMatchObject({
			trace_id: "claude",
			span_id: "second",
		});
		const runs = await delegatedRuns(telemetry, "claude");
		expect(runs.map((r) => [r.trace_id, r.span_id])).toEqual([
			["codex-1", "first"],
			["codex-2", "second"],
		]);
	});

	test("the launch may be stored after the run", async () => {
		await run("codex", 3);
		expect(await sessionOrigin(telemetry, "codex")).toBeNull();
		await launch("claude", "s", 0);
		expect(await sessionOrigin(telemetry, "codex")).toMatchObject({ trace_id: "claude" });
	});

	test("no link when two sessions could have started it, or none did in time", async () => {
		await launch("claude-a", "a", 0);
		await launch("claude-b", "b", 1);
		await run("ambiguous", 3);
		await run("much-later", 300);
		expect(await sessionOrigin(telemetry, "ambiguous")).toBeNull();
		expect(await sessionOrigin(telemetry, "much-later")).toBeNull();
		expect(await delegatedRuns(telemetry, "claude-a")).toEqual([]);
	});

	test("another user's launch is never linked", async () => {
		await launch("their-claude", "s", 0, theirs);
		await run("codex", 3);
		expect(await sessionOrigin(telemetry, "codex")).toBeNull();
	});
});
