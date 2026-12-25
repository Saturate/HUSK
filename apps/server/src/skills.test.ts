import { beforeEach, describe, expect, test } from "bun:test";
import type { InstalledSkill, SkillReport } from "@husk/contracts";
import type { app } from "./app.js";
import { createApiKey, createUser } from "./db.js";
import { lintSkills } from "./skill-lint.js";
import { SqliteTelemetryProvider } from "./telemetry-sqlite.js";
import { setTelemetryProvider } from "./telemetry.js";
import { createTestApp, getToken, setupAdmin } from "./test-helpers.js";

const skill = (name: string, over: Partial<InstalledSkill> = {}): InstalledSkill => ({
	name,
	plugin: null,
	description: `Use when working on ${name}.`,
	lines: 10,
	broken_links: [],
	...over,
});
const rulesOf = (skills: InstalledSkill[], name: string) =>
	lintSkills(skills)
		.get(name)
		?.map((f) => f.rule);

describe("lintSkills", () => {
	test("a short skill that says when to use it has no findings", () => {
		expect(rulesOf([skill("a")], "a")).toEqual([]);
	});

	test("reports size, description and link problems", () => {
		const skills = [
			skill("empty", { description: "" }),
			skill("vague", { description: "Makes charts nice." }),
			skill("wordy", { description: `Use when ${"x".repeat(1100)}` }),
			skill("long", { lines: 501 }),
			skill("links", { broken_links: ["gone.md"] }),
		];
		expect(rulesOf(skills, "empty")).toEqual(["no-description"]);
		expect(rulesOf(skills, "vague")).toEqual(["no-trigger"]);
		expect(rulesOf(skills, "wordy")).toEqual(["long-description"]);
		expect(rulesOf(skills, "long")).toEqual(["too-long"]);
		expect(rulesOf(skills, "links")).toEqual(["broken-link"]);
	});

	test("two descriptions with mostly the same words overlap, both ways", () => {
		const skills = [
			skill("one", { description: "Draft timesheet registrations from commits and calendar." }),
			skill("two", { description: "Draft timesheet registrations from calendar and chats." }),
			skill("other", { description: "Use when deploying containers." }),
		];
		expect(rulesOf(skills, "one")).toContain("overlap");
		expect(rulesOf(skills, "two")).toContain("overlap");
		expect(rulesOf(skills, "other")).toEqual([]);
	});
});

describe("skill reports", () => {
	let testApp: typeof app;
	let telemetry: SqliteTelemetryProvider;
	let token: string;
	let mine: { id: string; raw: string };
	const recent = new Date(Date.now() - 86_400_000).toISOString();

	async function makeKey(userId: string, name: string) {
		const raw = `husk_${name}_0123456789`;
		const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
		const id = createApiKey({
			userId,
			label: name,
			keyHash: Buffer.from(digest).toString("hex"),
			keyPrefix: raw.slice(0, 12),
			expiresAt: null,
		});
		return { id, raw };
	}

	function sendInventory(raw: string, body: unknown) {
		return testApp.request("/telemetry/ingest/skills", {
			method: "POST",
			headers: { Authorization: `Bearer ${raw}`, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	async function addSpan(
		apiKeyId: string,
		spanId: string,
		kind: "tool" | "prompt",
		inputSummary: string,
		opts: { startedAt?: string; status?: "ok" | "error" } = {},
	) {
		const traceId = `trace-${apiKeyId}`;
		const startedAt = opts.startedAt ?? recent;
		await telemetry.ensureTrace({
			traceId,
			apiKeyId,
			project: null,
			gitBranch: null,
			agentType: "claude-code",
			startedAt,
		});
		await telemetry.upsertSpan({
			traceId,
			spanId,
			kind,
			name: kind,
			toolName: kind === "tool" ? "Skill" : undefined,
			inputSummary,
			status: opts.status,
			startedAt,
			source: "transcript",
		});
	}

	async function reports(): Promise<Map<string, SkillReport>> {
		const res = await testApp.request("/telemetry/skills?days=90", {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(res.status).toBe(200);
		const body: SkillReport[] = await res.json();
		return new Map(body.map((r) => [r.name, r]));
	}

	beforeEach(async () => {
		testApp = createTestApp();
		telemetry = new SqliteTelemetryProvider();
		setTelemetryProvider(telemetry);
		const admin = await setupAdmin(testApp);
		token = await getToken(testApp);
		mine = await makeKey(admin.id, "mine");
	});

	test("counts agent calls and typed commands apart, and failures", async () => {
		await sendInventory(mine.raw, { host: "mac", skills: [skill("commit")] });
		await addSpan(mine.id, "1", "tool", '{"skill":"commit","args":"cut off here');
		await addSpan(mine.id, "2", "tool", '{"skill":"commit"}', { status: "error" });
		await addSpan(mine.id, "3", "prompt", "<command-name>/commit</command-name>");
		await addSpan(mine.id, "4", "prompt", "<command-name>/clear</command-name>");
		const all = await reports();
		expect(all.get("commit")).toMatchObject({
			called_by_agent: 2,
			typed_by_user: 1,
			failed: 1,
			sessions: 1,
			last_used_at: recent,
			findings: [],
		});
		expect(all.has("clear")).toBe(false);
	});

	test("an installed skill without recent use is unused; a used one not on disk has no lint", async () => {
		await sendInventory(mine.raw, { host: "mac", skills: [skill("old")] });
		await addSpan(mine.id, "1", "tool", '{"skill":"old"}', {
			startedAt: "2020-01-01T00:00:00.000Z",
		});
		await addSpan(mine.id, "2", "tool", '{"skill":"built-in"}');
		const all = await reports();
		expect(all.get("old")?.findings.map((f) => f.rule)).toEqual(["unused"]);
		expect(all.get("built-in")).toMatchObject({ installed: null, findings: [] });
	});

	test("a new inventory replaces that host's old one and keeps other hosts", async () => {
		await sendInventory(mine.raw, { host: "mac", skills: [skill("gone"), skill("kept")] });
		await sendInventory(mine.raw, { host: "pc", skills: [skill("kept")] });
		await sendInventory(mine.raw, { host: "mac", skills: [skill("kept")] });
		const all = await reports();
		expect([...all.keys()]).toEqual(["kept"]);
		expect(all.get("kept")?.installed?.hosts.toSorted()).toEqual(["mac", "pc"]);
	});

	test("another user's skills and calls stay out", async () => {
		const theirs = await makeKey(createUser("other", "x"), "other");
		await sendInventory(theirs.raw, { host: "mac", skills: [skill("secret")] });
		await addSpan(theirs.id, "1", "tool", '{"skill":"theirs"}');
		expect((await reports()).size).toBe(0);
	});

	test("a malformed inventory is refused", async () => {
		expect((await sendInventory(mine.raw, { host: "mac", skills: [{ name: "x" }] })).status).toBe(
			400,
		);
	});
});
