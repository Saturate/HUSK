import { beforeEach, describe, expect, test } from "bun:test";
import type { RateLimit } from "@husk/contracts";
import type { app } from "./app.js";
import { createApiKey, createUser } from "./db.js";
import { recordRateLimit } from "./rate-limits.js";
import { SqliteTelemetryProvider } from "./telemetry-sqlite.js";
import { setTelemetryProvider } from "./telemetry.js";
import { createTestApp, getToken, setupAdmin } from "./test-helpers.js";

let testApp: typeof app;
let token: string;

function sample(apiKeyId: string, window: "five_hour" | "seven_day", at: string, used: number) {
	recordRateLimit({
		apiKeyId,
		agent: "codex",
		sessionId: "s",
		window,
		usedPercent: used,
		resetsAt: Date.parse("2026-12-02T12:00:00Z") / 1000,
		observedAt: at,
	});
}

beforeEach(async () => {
	testApp = createTestApp();
	setTelemetryProvider(new SqliteTelemetryProvider());
	const admin = await setupAdmin(testApp);
	token = await getToken(testApp);
	const mine = createApiKey({
		userId: admin.id,
		label: "k",
		keyHash: "h",
		keyPrefix: "husk_a",
		expiresAt: null,
	});
	sample(mine, "five_hour", "2026-12-02T08:00:00.000Z", 10);
	sample(mine, "five_hour", "2026-12-02T09:00:00.000Z", 25);
	sample(mine, "seven_day", "2026-12-02T09:00:00.000Z", 40);
	sample(mine, "five_hour", "2026-11-20T09:00:00.000Z", 90);
	const other = createUser("other", null, { role: "user" });
	const theirs = createApiKey({
		userId: other,
		label: "o",
		keyHash: "h2",
		keyPrefix: "husk_o",
		expiresAt: null,
	});
	sample(theirs, "five_hour", "2026-12-02T08:30:00.000Z", 77);
});

describe("GET /telemetry/rate-limits/history", () => {
	test("returns this user's samples for one agent and window, oldest first, from a date", async () => {
		const res = await testApp.request(
			"/telemetry/rate-limits/history?agent=codex&window=five_hour&from=2026-12-01",
			{ headers: { Authorization: `Bearer ${token}` } },
		);
		expect(res.status).toBe(200);
		const rows: RateLimit[] = await res.json();
		expect(rows.map((r) => [r.observed_at, r.used_percent])).toEqual([
			["2026-12-02T08:00:00.000Z", 10],
			["2026-12-02T09:00:00.000Z", 25],
		]);
		expect(rows[0]?.resets_at).toBe("2026-12-02T12:00:00.000Z");
	});

	test("agent and window are required", async () => {
		const res = await testApp.request("/telemetry/rate-limits/history?agent=codex", {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(res.status).toBe(400);
	});
});
