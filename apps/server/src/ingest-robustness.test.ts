import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KeyScope } from "@husk/contracts";
import type { app } from "./app.js";
import { launchesCodex } from "./codex-runs.js";
import { createApiKey, createUser, getDb } from "./db.js";
import { migrateRateLimitKeys } from "./rate-limit-keys.js";
import { recordRateLimit } from "./rate-limits.js";
import { reparse } from "./reparse.js";
import { SqliteTelemetryProvider } from "./telemetry-sqlite.js";
import { setTelemetryProvider } from "./telemetry.js";
import { createRegularUser, createTestApp, getToken, setupAdmin } from "./test-helpers.js";

let testApp: typeof app;
let telemetry: SqliteTelemetryProvider;
let rawDir: string;
let admin: string;
let adminId: string;
const previousRawDir = process.env.HUSK_RAW_DIR;

beforeEach(async () => {
	rawDir = mkdtempSync(join(tmpdir(), "husk-robust-"));
	process.env.HUSK_RAW_DIR = rawDir;
	testApp = createTestApp();
	telemetry = new SqliteTelemetryProvider();
	setTelemetryProvider(telemetry);
	adminId = (await setupAdmin(testApp)).id;
	admin = await getToken(testApp);
});

afterEach(() => {
	rmSync(rawDir, { recursive: true, force: true });
	if (previousRawDir === undefined) Reflect.deleteProperty(process.env, "HUSK_RAW_DIR");
	else process.env.HUSK_RAW_DIR = previousRawDir;
});

async function keyFor(userId: string, scopes?: KeyScope[]): Promise<{ id: string; raw: string }> {
	const raw = `husk_${crypto.randomUUID().replaceAll("-", "")}`;
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
	const id = createApiKey({
		userId,
		label: "test",
		keyHash: Buffer.from(digest).toString("hex"),
		keyPrefix: raw.slice(0, 12),
		expiresAt: null,
		scopes,
	});
	return { id, raw };
}

function get(path: string, token = admin) {
	return testApp.request(path, { headers: { Authorization: `Bearer ${token}` } });
}

function post(path: string, token: string, body: unknown) {
	return testApp.request(path, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

function sendLines(token: string, source: string, file: string, lines: unknown[], first = 0) {
	return post("/telemetry/ingest/events", token, {
		host: "laptop",
		events: lines.map((line, i) => ({
			source,
			file,
			offset: first + i,
			line: JSON.stringify(line),
		})),
	});
}

const at = (second: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, second)).toISOString();
const countOf = (table: string) =>
	getDb().query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n;
const summaries = (kind: string) =>
	getDb()
		.query<{ input_summary: string | null }, [string]>(
			"SELECT input_summary FROM spans WHERE kind = ? ORDER BY started_at",
		)
		.all(kind)
		.map((r) => r.input_summary);

describe("timestamps", () => {
	test("a session that starts at no real time is refused", async () => {
		const key = await keyFor(adminId);
		for (const body of [{ trace_id: "t", started_at: "not-a-date" }, null, { trace_id: {} }]) {
			expect((await post("/telemetry/ingest/traces", key.raw, body)).status).toBe(400);
		}
		expect((await get("/telemetry/sessions?all=1")).status).toBe(200);
	});

	test("invalid spans are counted and the valid ones stored", async () => {
		const key = await keyFor(adminId);
		const span = { trace_id: "t", name: "turn", kind: "turn", started_at: at(0) };
		const res = await post("/telemetry/ingest/spans", key.raw, {
			spans: [
				null,
				{ ...span, span_id: "bad-date", started_at: "garbage" },
				{ ...span, span_id: "bad-kind", kind: "nonsense" },
				{ ...span, span_id: "good" },
			],
		});
		expect(await res.json()).toMatchObject({ created: 1, invalid: 3 });
	});

	test("a bad time already stored does not take the lists down", async () => {
		const key = await keyFor(adminId);
		await telemetry.ensureTrace({ traceId: "old", apiKeyId: key.id, startedAt: "not-a-date" });
		expect((await get("/telemetry/sessions?all=1")).status).toBe(200);
		expect((await get("/telemetry/live?all=1")).status).toBe(200);
	});

	test("an ended session's end time carries its zone", async () => {
		const key = await keyFor(adminId);
		await telemetry.ensureTrace({ traceId: "t", apiKeyId: key.id });
		await telemetry.endTrace("t", {});
		const trace = await telemetry.getTrace("t");
		expect(trace?.ended_at).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/);
	});

	test("one OTLP span with a bad time does not drop the rest", async () => {
		const key = await keyFor(adminId);
		const span = (id: string, startTimeUnixNano: string) => ({
			traceId: "a".repeat(32),
			spanId: id.repeat(16),
			name: "turn",
			startTimeUnixNano,
		});
		const good = "1796119200000000000";
		const res = await post("/v1/traces", key.raw, {
			resourceSpans: [
				{ scopeSpans: [{ spans: [span("1", good), span("2", "abc"), span("3", good)] }] },
			],
		});
		expect(res.status).toBe(200);
		expect(countOf("spans")).toBe(3);
	});
});

describe("launchesCodex on hostile commands", () => {
	test.each([
		["unterminated heredoc", `cat <<EOF\n${"\n".repeat(400_000)}x`],
		["repeated options", "codex - ".repeat(60_000)],
		["spaces", `codex -${" ".repeat(400_000)}`],
		["many heredocs", "a << b\n".repeat(60_000)],
	])("stays fast: %s", (_, command) => {
		const start = performance.now();
		expect(launchesCodex(command)).toBe(false);
		expect(performance.now() - start).toBeLessThan(500);
	});

	test("finds a launch after a long heredoc", () => {
		const brief = "do this\n".repeat(20_000);
		expect(launchesCodex(`cat > b.md <<'EOF'\n${brief}EOF\ncodex exec "$(cat b.md)"`)).toBe(true);
	});
});

describe("the first text of a prompt or subagent wins", () => {
	const typed = (second: number, text: string) => ({
		type: "user",
		sessionId: "s1",
		promptId: "p1",
		uuid: `u${second}`,
		timestamp: at(second),
		message: { role: "user", content: text },
	});
	const delegated = (second: number, text: string) => ({
		...typed(second, text),
		isSidechain: true,
		agentId: "a1",
	});

	test.each([
		["prompt", typed],
		["subagent", delegated],
	])("%s, wherever the batch splits and on re-import", async (kind, line) => {
		const key = await keyFor(adminId);
		const lines = [line(1, "Fix the login bug"), line(2, "[Request interrupted by user]")];
		await sendLines(key.raw, "claude-code", "one.jsonl", lines);
		expect(summaries(kind)).toEqual(["Fix the login bug"]);

		getDb().run("DELETE FROM spans");
		await sendLines(key.raw, "claude-code", "two.jsonl", lines.slice(0, 1));
		await sendLines(key.raw, "claude-code", "two.jsonl", lines.slice(1), 1);
		expect(summaries(kind)).toEqual(["Fix the login bug"]);

		getDb().run("UPDATE spans SET input_summary = '[Request interrupted by user]'");
		await reparse("claude-code");
		expect(summaries(kind)).toEqual(["Fix the login bug"]);
	});
});

describe("usage history", () => {
	const sample = (apiKeyId: string, minute: number, usedPercent = 1) => ({
		apiKeyId,
		agent: "claude-code",
		sessionId: "s",
		window: "five_hour" as const,
		usedPercent,
		resetsAt: null,
		observedAt: new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString(),
	});

	test("keeps the newest samples when there are more than fit", async () => {
		const key = await keyFor(adminId);
		getDb().transaction(() => {
			for (let i = 0; i < 5100; i++) recordRateLimit(sample(key.id, i));
		})();
		const rows: { observed_at: string }[] = await (
			await get("/telemetry/rate-limits/history?agent=claude-code&window=five_hour")
		).json();
		expect(rows).toHaveLength(5000);
		expect(rows.at(-1)?.observed_at).toBe(sample(key.id, 5099).observedAt);
		expect(rows[0]?.observed_at).toBe(sample(key.id, 100).observedAt);
	});

	test("the same sample through another of the user's keys is stored once", async () => {
		const [first, second] = [await keyFor(adminId), await keyFor(adminId)];
		recordRateLimit(sample(first.id, 1));
		recordRateLimit(sample(second.id, 1));
		const other = await keyFor(createUser("other", "x"));
		recordRateLimit(sample(other.id, 1));
		expect(countOf("rate_limit_samples")).toBe(2);
	});

	test("samples keyed per API key are re-keyed once, losing only exact duplicates", async () => {
		const [first, second] = [await keyFor(adminId), await keyFor(adminId)];
		const insert = getDb().query(
			`INSERT INTO rate_limit_samples (id, dedupe_key, api_key_id, agent, session_id, window, used_percent, observed_at)
			 VALUES (?, ?, ?, 'claude-code', 's', 'five_hour', ?, ?)`,
		);
		insert.run("a", "old-a", first.id, 1, sample("", 1).observedAt);
		insert.run("a-again", "old-b", second.id, 1, sample("", 1).observedAt);
		insert.run("differs", "old-c", second.id, 9, sample("", 1).observedAt);
		insert.run("later", "old-d", second.id, 1, sample("", 2).observedAt);

		getDb().run("DELETE FROM config WHERE key = 'rate_limit_keys'");
		migrateRateLimitKeys(getDb());
		const ids = () =>
			getDb()
				.query<{ id: string }, []>("SELECT id FROM rate_limit_samples ORDER BY id")
				.all()
				.map((r) => r.id);
		expect(ids()).toEqual(["a", "differs", "later"]);
		recordRateLimit(sample(first.id, 1));
		recordRateLimit(sample(first.id, 2));
		expect(ids()).toHaveLength(3);
	});
});

describe("session list parameters", () => {
	test("limit and offset are kept within bounds", async () => {
		const key = await keyFor(adminId);
		for (let i = 0; i < 210; i++) {
			await telemetry.ensureTrace({ traceId: `t${i}`, apiKeyId: key.id, startedAt: at(0) });
		}
		const lengthFor = async (query: string) => {
			const res = await get(`/telemetry/sessions?${query}`);
			expect(res.status).toBe(200);
			const rows: unknown[] = await res.json();
			return rows.length;
		};
		expect(await lengthFor("limit=-1")).toBe(1);
		expect(await lengthFor("limit=999")).toBe(200);
		expect(await lengthFor("limit=abc")).toBe(50);
		expect(await lengthFor("limit=1.5")).toBe(50);
		expect(await lengthFor("offset=-5&limit=10")).toBe(10);
	});

	test("search ignores case in every alphabet and takes wildcards literally", async () => {
		const key = await keyFor(adminId);
		await telemetry.ensureTrace({ traceId: "t", apiKeyId: key.id });
		await telemetry.setTraceTitle("t", "Ændre Økonomi siden [50%*] ß", "custom");
		const found = async (q: string) => {
			const rows: unknown[] = await (
				await get(`/telemetry/sessions?q=${encodeURIComponent(q)}`)
			).json();
			return rows.length;
		};
		for (const q of ["økonomi", "ØKONOMI", "ændre", "SIDEN", "[50%*]", "ß"]) {
			expect(await found(q)).toBe(1);
		}
		for (const q of ["konom?", "s*n", "[æ]"]) expect(await found(q)).toBe(0);
	});
});

describe("ownership and cleanup", () => {
	const message = (sessionId: string) => ({
		type: "user",
		sessionId,
		uuid: "u1",
		timestamp: at(1),
		message: { role: "user", content: "hi" },
	});

	test("events for another user's session are counted as rejected", async () => {
		const mine = await keyFor(adminId);
		const theirs = await keyFor(createUser("bob", "x"));
		await sendLines(mine.raw, "claude-code", "a.jsonl", [message("shared")]);
		const res = await sendLines(theirs.raw, "claude-code", "b.jsonl", [message("shared")]);
		expect(await res.json()).toMatchObject({ accepted: 1, spans: 0, rejected: 1 });
	});

	test("deleting a user removes their sessions and raw files, and nobody else's", async () => {
		const user = await createRegularUser(testApp, admin);
		const theirs = await keyFor(user.id);
		const mine = await keyFor(adminId);
		for (const [key, session] of [
			[theirs, "theirs"],
			[mine, "mine"],
		] as const) {
			await sendLines(key.raw, "claude-code", "a.jsonl", [message(session)]);
			await sendLines(key.raw, "claude-code-usage", "u.jsonl", [
				{
					observed_at: Date.parse(at(1)),
					usage: { session_id: session, rate_limits: { five_hour: { used_percentage: 5 } } },
				},
			]);
			await telemetry.ensureTrace({ traceId: `ended-${session}`, apiKeyId: key.id });
			await telemetry.endTrace(`ended-${session}`, {});
		}
		expect(readdirSync(rawDir)).toHaveLength(2);

		const res = await testApp.request(`/api/users/${user.id}`, {
			method: "DELETE",
			headers: { Authorization: `Bearer ${admin}` },
		});
		expect(res.status).toBe(200);
		expect(countOf("traces")).toBe(2);
		expect(countOf("spans")).toBe(1);
		expect(countOf("rate_limit_samples")).toBe(1);
		expect(countOf("raw_streams")).toBe(2);
		expect(readdirSync(rawDir)).toHaveLength(1);
	});

	test("a blob whose file is gone is asked for again", async () => {
		const key = await keyFor(adminId);
		const bytes = new TextEncoder().encode("hello");
		const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
		const upload = () =>
			testApp.request(`/telemetry/ingest/blobs/${sha256}?source=x&host=h&path=p`, {
				method: "PUT",
				headers: { Authorization: `Bearer ${key.raw}` },
				body: bytes,
			});
		const missing = async () => {
			const res = await post("/telemetry/ingest/blobs/check", key.raw, {
				host: "h",
				items: [{ source: "x", path: "p", sha256, size: 5 }],
			});
			const body: { missing: string[] } = await res.json();
			return body.missing;
		};
		await upload();
		expect(await missing()).toEqual([]);
		rmSync(join(rawDir, "blobs"), { recursive: true });
		expect(await missing()).toEqual([sha256]);
		await upload();
		expect(await missing()).toEqual([]);
		expect(existsSync(join(rawDir, "blobs"))).toBe(true);
	});

	test("a request stored before merged span ids is listed once", async () => {
		const key = await keyFor(adminId);
		await telemetry.ensureTrace({ traceId: "t", apiKeyId: key.id, startedAt: at(0) });
		const turn = {
			traceId: "t",
			kind: "turn" as const,
			name: "turn",
			startedAt: at(1),
			attributes: { request_id: "r1" },
		};
		await telemetry.createSpan({ ...turn, spanId: "legacy" });
		await telemetry.upsertSpan({ ...turn, spanId: "merged", source: "transcript" });
		await telemetry.createSpan({ ...turn, spanId: "other", attributes: null });
		const { events } = await telemetry.sessionEvents("t");
		expect(events.map((e) => e.span_id).sort()).toEqual(["merged", "other"]);
	});
});

describe("opening one session by id", () => {
	const paths = ["/telemetry/sessions/theirs/events", "/telemetry/sessions/theirs/spans/span-1"];
	const statuses = (token: string) =>
		Promise.all(
			[...paths, "/telemetry/traces/theirs"].map(async (path) => (await get(path, token)).status),
		);

	beforeEach(async () => {
		const owner = await keyFor(createUser("owner", "x"));
		await telemetry.ensureTrace({ traceId: "theirs", apiKeyId: owner.id, startedAt: at(0) });
		await telemetry.createSpan({
			traceId: "theirs",
			spanId: "span-1",
			kind: "tool",
			name: "tool/x",
			startedAt: at(1),
		});
	});

	test("a signed-in admin may open anyone's", async () => {
		expect(await statuses(admin)).toEqual([200, 200, 200]);
	});

	test("other users may not", async () => {
		const user = await createRegularUser(testApp, admin);
		expect(await statuses(user.token)).toEqual([404, 404, 404]);
	});

	test("an admin's app key reads as a regular user", async () => {
		const key = await keyFor(adminId, ["app"]);
		expect(await statuses(key.raw)).toEqual([404, 404, 404]);
	});

	test("an ingest-only key is refused", async () => {
		const key = await keyFor(adminId, ["ingest"]);
		expect(await statuses(key.raw)).toEqual([401, 401, 401]);
	});

	test("the session list still shows admins only their own", async () => {
		const rows: unknown[] = await (await get("/telemetry/sessions")).json();
		expect(rows).toEqual([]);
	});
});

test("a server without users answers 503 with a code of its own", async () => {
	const res = await createTestApp().request("/api/auth/me");
	expect(res.status).toBe(503);
	expect(await res.json()).toMatchObject({
		code: "setup_required",
		error: "Server not configured. Visit /setup to create an admin.",
	});
});
