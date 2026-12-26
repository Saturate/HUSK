import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { app } from "./app.js";
import { SqliteTelemetryProvider } from "./telemetry-sqlite.js";
import { setTelemetryProvider } from "./telemetry.js";
import { createRegularUser, createTestApp, getToken, setupAdmin } from "./test-helpers.js";

let testApp: typeof app;
let rawDir: string;
const previousRawDir = process.env.HUSK_RAW_DIR;

beforeEach(() => {
	rawDir = mkdtempSync(join(tmpdir(), "husk-scopes-"));
	process.env.HUSK_RAW_DIR = rawDir;
	testApp = createTestApp();
	setTelemetryProvider(new SqliteTelemetryProvider());
});

afterEach(() => {
	rmSync(rawDir, { recursive: true, force: true });
	if (previousRawDir === undefined) Reflect.deleteProperty(process.env, "HUSK_RAW_DIR");
	else process.env.HUSK_RAW_DIR = previousRawDir;
});

function call(path: string, auth: string, init: RequestInit = {}) {
	return testApp.request(path, {
		...init,
		headers: {
			Authorization: `Bearer ${auth}`,
			"Content-Type": "application/json",
			...init.headers,
		},
	});
}

async function newKey(session: string, scopes?: string[]): Promise<string> {
	const res = await call("/api/keys", session, {
		method: "POST",
		body: JSON.stringify({ label: "k", ...(scopes ? { scopes } : {}) }),
	});
	expect(res.status).toBe(201);
	const body: { key: string } = await res.json();
	return body.key;
}

/** One Claude Code session with a turn and a tool call, sent with `key`. */
function sendSession(key: string, sessionId: string) {
	const ts = new Date().toISOString();
	const lines = [
		{
			type: "user",
			sessionId,
			uuid: `${sessionId}-u`,
			timestamp: ts,
			message: { role: "user", content: "hi" },
		},
		{
			type: "assistant",
			sessionId,
			uuid: `${sessionId}-a`,
			requestId: `${sessionId}-req`,
			timestamp: ts,
			message: {
				role: "assistant",
				model: "claude-opus-5-5",
				usage: { input_tokens: 10, output_tokens: 5 },
				content: [
					{ type: "tool_use", id: `${sessionId}-tool`, name: "Bash", input: { command: "ls" } },
				],
			},
		},
	];
	return call("/telemetry/ingest/events", key, {
		method: "POST",
		body: JSON.stringify({
			host: "h",
			events: lines.map((l, i) => ({
				source: "claude-code",
				file: `${sessionId}.jsonl`,
				offset: i,
				line: JSON.stringify(l),
			})),
		}),
	});
}

async function traceIds(auth: string, query = ""): Promise<string[]> {
	const res = await call(`/telemetry/traces${query}`, auth);
	expect(res.status).toBe(200);
	const rows: { trace_id: string }[] = await res.json();
	return rows.map((r) => r.trace_id).sort();
}

describe("API key scopes", () => {
	test("keys created without scopes can ingest and use memory tools, as before", async () => {
		await setupAdmin(testApp);
		const key = await newKey(await getToken(testApp));
		expect((await sendSession(key, "s1")).status).toBe(200);
		const mcp = await call("/mcp", key, {
			method: "POST",
			headers: { Accept: "application/json, text/event-stream" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
		});
		expect(mcp.status).toBe(200);
		const list: { scopes: string[] }[] = await (
			await call("/api/keys", await getToken(testApp))
		).json();
		expect(list[0]?.scopes).toEqual(["ingest", "memory"]);
	});

	test("an app key reads its owner's data but cannot ingest or use memory tools", async () => {
		await setupAdmin(testApp);
		const session = await getToken(testApp);
		await sendSession(await newKey(session, ["ingest"]), "s1");
		const appKey = await newKey(session, ["app"]);

		expect((await traceIds(appKey)).length).toBe(1);
		expect((await sendSession(appKey, "s2")).status).toBe(403);
		const mcp = await call("/mcp", appKey, {
			method: "POST",
			headers: { Accept: "application/json, text/event-stream" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
		});
		expect(mcp.status).toBe(403);
	});

	test("an ingest-only key cannot read anything", async () => {
		await setupAdmin(testApp);
		const key = await newKey(await getToken(testApp), ["ingest"]);
		expect((await call("/telemetry/traces", key)).status).toBe(401);
	});

	test("an admin's app key has no admin powers", async () => {
		await setupAdmin(testApp);
		const session = await getToken(testApp);
		const other = await createRegularUser(testApp, session);
		await sendSession(await newKey(other.token, ["ingest"]), "theirs");
		const appKey = await newKey(session, ["app"]);

		expect(await traceIds(appKey, "?all=1")).toEqual([]);
		expect((await call("/api/users", appKey)).status).toBe(401);
		expect(
			(await call("/api/keys", appKey, { method: "POST", body: '{"label":"x"}' })).status,
		).toBe(401);
	});

	test("unknown scopes are refused", async () => {
		await setupAdmin(testApp);
		const res = await call("/api/keys", await getToken(testApp), {
			method: "POST",
			body: JSON.stringify({ label: "k", scopes: ["root"] }),
		});
		expect(res.status).toBe(400);
	});
});

describe("telemetry queries are per user", () => {
	test("users see only their own traces, stats and trace details; admins can ask for everyone's", async () => {
		await setupAdmin(testApp);
		const adminSession = await getToken(testApp);
		const other = await createRegularUser(testApp, adminSession);
		await sendSession(await newKey(adminSession), "admin-session");
		await sendSession(await newKey(other.token), "user-session");

		const mine = await traceIds(other.token);
		expect(mine).toHaveLength(1);
		const adminOwn = await traceIds(adminSession);
		expect(adminOwn).toHaveLength(1);
		expect(adminOwn).not.toEqual(mine);
		expect(await traceIds(adminSession, "?all=1")).toHaveLength(2);
		expect(await traceIds(other.token, "?all=1")).toEqual(mine);

		expect((await call(`/telemetry/traces/${adminOwn[0]}`, other.token)).status).toBe(404);
		expect((await call(`/telemetry/traces/${mine[0]}`, other.token)).status).toBe(200);

		const tools: { call_count: number }[] = await (
			await call("/telemetry/stats/tools", other.token)
		).json();
		expect(tools.reduce((n, t) => n + t.call_count, 0)).toBe(1);
		const allTools: { call_count: number }[] = await (
			await call("/telemetry/stats/tools?all=1", adminSession)
		).json();
		expect(allTools.reduce((n, t) => n + t.call_count, 0)).toBe(2);

		const agents: { session_count: number }[] = await (
			await call("/telemetry/agents", other.token)
		).json();
		expect(agents.reduce((n, a) => n + a.session_count, 0)).toBe(1);
	});
});

describe("MCP telemetry tools are per user", () => {
	async function tool(key: string, name: string, args: Record<string, unknown>): Promise<string> {
		const res = await call("/mcp", key, {
			method: "POST",
			headers: { Accept: "application/json, text/event-stream" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name, arguments: args },
			}),
		});
		const body: { result?: { content?: { text?: string }[] } } = await res.json();
		return body.result?.content?.[0]?.text ?? "";
	}

	test("another user's trace reads as not found and its spans as empty", async () => {
		await setupAdmin(testApp);
		const adminSession = await getToken(testApp);
		const other = await createRegularUser(testApp, adminSession);
		const ownerKey = await newKey(adminSession);
		await sendSession(ownerKey, "private-session");
		const [traceId] = await traceIds(adminSession);
		const otherKey = await newKey(other.token);

		expect(await tool(otherKey, "get_trace_summary", { trace_id: traceId })).toBe(
			"Trace not found.",
		);
		expect(await tool(ownerKey, "get_trace_summary", { trace_id: traceId })).not.toBe(
			"Trace not found.",
		);
		const spans = await tool(otherKey, "get_trace_spans", { trace_id: traceId });
		expect(spans).not.toContain("Bash");
	});
});
