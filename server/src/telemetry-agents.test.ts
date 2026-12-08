import { beforeEach, describe, expect, test } from "bun:test";
import type { app } from "./app.js";
import { createApiKey } from "./db.js";
import { SqliteTelemetryProvider } from "./telemetry-sqlite.js";
import { setTelemetryProvider } from "./telemetry.js";
import { createTestApp, getToken, setupAdmin } from "./test-helpers.js";

let testApp: typeof app;
let telemetry: SqliteTelemetryProvider;
let token: string;

beforeEach(async () => {
	testApp = createTestApp();
	telemetry = new SqliteTelemetryProvider();
	setTelemetryProvider(telemetry);
	const admin = await setupAdmin(testApp);
	token = await getToken(testApp);
	const apiKeyId = createApiKey({
		userId: admin.id,
		label: "collector",
		keyHash: "h",
		keyPrefix: "husk_x",
		expiresAt: null,
	});
	const sessions: [string, string | null][] = [
		["t-claude-1", "claude-code"],
		["t-claude-2", "claude-code"],
		["t-codex", "codex"],
		["t-opencode", "opencode"],
		["t-none", null],
	];
	for (const [traceId, agentType] of sessions) {
		await telemetry.ensureTrace({
			traceId,
			apiKeyId,
			project: null,
			gitBranch: null,
			agentType,
			startedAt: "2026-12-01T10:00:00.000Z",
		});
	}
});

function get(path: string) {
	return testApp.request(path, { headers: { Authorization: `Bearer ${token}` } });
}

describe("agents in the trace API", () => {
	test("lists each agent with its session count, busiest first", async () => {
		const res = await get("/telemetry/agents");
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual([
			{ agent_type: "claude-code", session_count: 2 },
			{ agent_type: "codex", session_count: 1 },
			{ agent_type: "opencode", session_count: 1 },
		]);
	});

	test("traces filter by agent", async () => {
		const res = await get("/telemetry/traces?agent=claude-code");
		const rows: { trace_id: string; agent_type: string }[] = await res.json();
		expect(rows.map((r) => r.trace_id).sort()).toEqual(["t-claude-1", "t-claude-2"]);
		expect(await (await get("/telemetry/traces")).json()).toHaveLength(5);
	});
});
