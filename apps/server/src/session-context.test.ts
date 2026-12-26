import { beforeEach, describe, expect, test } from "bun:test";
import type { app } from "./app.js";
import { createApiKey, createUser } from "./db.js";
import type { KeyScope } from "./env.js";
import { traceIdForSession } from "./span-ids.js";
import { SqliteTelemetryProvider } from "./telemetry-sqlite.js";
import { setTelemetryProvider } from "./telemetry.js";
import { createTestApp, setupAdmin } from "./test-helpers.js";

let testApp: typeof app;
let telemetry: SqliteTelemetryProvider;
let userId: string;
let key: { id: string; raw: string };

async function makeKey(owner: string, name: string, scopes?: KeyScope[]) {
	const raw = `husk_${name}_0123456789`;
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
	const id = createApiKey({
		userId: owner,
		label: name,
		keyHash: Buffer.from(digest).toString("hex"),
		keyPrefix: raw.slice(0, 12),
		expiresAt: null,
		scopes,
	});
	return { id, raw };
}

async function addSession(
	sessionId: string,
	day: number,
	opts: { title?: string; reply?: string; project?: string; apiKeyId?: string } = {},
) {
	const traceId = traceIdForSession(sessionId);
	const startedAt = `2026-12-${String(day).padStart(2, "0")}T10:00:00.000Z`;
	await telemetry.ensureTrace({
		traceId,
		apiKeyId: opts.apiKeyId ?? key.id,
		project: opts.project ?? "me/app",
		gitBranch: "main",
		agentType: "claude-code",
		startedAt,
	});
	await telemetry.setTraceTitle(traceId, opts.title ?? `Session ${sessionId}`, "prompt");
	if (opts.reply === "") return;
	await telemetry.upsertSpan({
		traceId,
		spanId: "r1",
		kind: "reply",
		name: "reply",
		outputSummary: opts.reply ?? `Reply of ${sessionId}`,
		startedAt,
		source: "transcript",
	});
}

function ask(raw: string, query: string) {
	return testApp.request(`/telemetry/session-context?${query}`, {
		headers: { Authorization: `Bearer ${raw}` },
	});
}

async function contextOf(query = "project=me/app"): Promise<string> {
	const res = await ask(key.raw, query);
	expect(res.status).toBe(200);
	const body: { context: string } = await res.json();
	return body.context;
}

beforeEach(async () => {
	testApp = createTestApp();
	telemetry = new SqliteTelemetryProvider();
	setTelemetryProvider(telemetry);
	userId = (await setupAdmin(testApp)).id;
	key = await makeKey(userId, "mine");
});

describe("GET /telemetry/session-context", () => {
	test("quotes the last reply of the three latest sessions, newest first", async () => {
		for (const day of [1, 2, 3, 4]) await addSession(`d${day}`, day);
		const text = await contextOf();
		expect(text.indexOf("> Reply of d4")).toBeGreaterThan(0);
		expect(text.indexOf("> Reply of d4")).toBeLessThan(text.indexOf("> Reply of d3"));
		expect(text).toContain("> Reply of d2");
		expect(text).not.toContain("Reply of d1");
	});

	test("leaves out the asking session, other projects and other users", async () => {
		const otherId = createUser("other", "x");
		const otherKey = await makeKey(otherId, "other");
		await addSession("mine", 1);
		await addSession("asking", 2);
		await addSession("elsewhere", 3, { project: "me/other" });
		await addSession("theirs", 4, { apiKeyId: otherKey.id });
		const text = await contextOf("project=me/app&session_id=asking");
		expect(text).toContain("Reply of mine");
		expect(text).not.toMatch(/Reply of (asking|elsewhere|theirs)/);
	});

	test("a long reply keeps its start and its end", async () => {
		await addSession("long", 1, { reply: `START ${"x".repeat(5000)} Next: ship it` });
		const text = await contextOf();
		expect(text).toContain("START");
		expect(text).toContain("Next: ship it");
		expect(text.length).toBeLessThan(1500);
	});

	test("is empty when no session has a reply", async () => {
		await addSession("silent", 1, { reply: "" });
		expect(await contextOf()).toBe("");
	});

	test("an ingest-only key can't read sessions back", async () => {
		const writeOnly = await makeKey(userId, "writer", ["ingest"]);
		expect((await ask(writeOnly.raw, "project=me/app")).status).toBe(403);
	});
});
