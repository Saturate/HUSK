import { expect, test } from "claude-code/testing";

const MEASURE = {
	context: { window: 200000 },
	rateLimits: [
		{ kind: "five_hour", percentUsed: 23.5, resetsAt: "2026-12-25T12:00:00.000Z" },
		{ kind: "seven_day", percentUsed: 40 },
	],
	cost: { usd: 1.25 },
};
const OPTIONS = { collector_path: "/bin/husk-collector", husk_home: "/husk" };
const BASE_BLOCK = { name: "currentDate", text: "today" };

function ran(exitCode: number, stdout: string, stderr = "") {
	return {
		value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false },
	};
}

test("a moved limit is recorded by the collector", { options: OPTIONS }, async ($, on) => {
	const runs: { argv: readonly string[]; stdin?: string; env?: Record<string, string> }[] = [];
	on("session.id", () => ({ value: "s1" }));
	on("session.cwd", () => ({ value: "/repo" }));
	on("session.measure", (_, e) => ({ changed: e.changed }));
	on("process.run", (_, e) => {
		runs.push({ argv: e.argv, stdin: e.init?.stdin, env: e.init?.env });
		return ran(0, "");
	});
	await $.session.measure({ ...MEASURE, changed: ["rateLimits"] });
	expect(runs.length).toBe(1);
	expect(runs[0]?.argv).toEqual(["/bin/husk-collector", "record-usage"]);
	expect(runs[0]?.env).toEqual({ HUSK_HOME: "/husk" });
	expect(JSON.parse(runs[0]?.stdin ?? "")).toEqual({
		session_id: "s1",
		workspace: { current_dir: "/repo" },
		cost: { total_cost_usd: 1.25 },
		rate_limits: {
			five_hour: { used_percentage: 23.5, resets_at: 1798200000 },
			seven_day: { used_percentage: 40, resets_at: null },
		},
	});
});

test(
	"a tilde in the paths means the home folder",
	{ options: { collector_path: "~/bin/husk-collector", husk_home: "~/.husk/local" } },
	async ($, on) => {
		let run: { argv: readonly string[]; env?: Record<string, string> } | undefined;
		on("env.get", () => ({ value: "/Users/me" }));
		on("session.id", () => ({ value: "s1" }));
		on("session.cwd", () => ({ value: "/repo" }));
		on("session.measure", (_, e) => ({ changed: e.changed }));
		on("process.run", (_, e) => {
			run = { argv: e.argv, env: e.init?.env };
			return ran(0, "");
		});
		await $.session.measure({ ...MEASURE, changed: ["cost"] });
		expect(run?.argv[0]).toBe("/Users/me/bin/husk-collector");
		expect(run?.env).toEqual({ HUSK_HOME: "/Users/me/.husk/local" });
	},
);

test(
	"a relative path is refused instead of writing into the project",
	{ options: { ...OPTIONS, husk_home: "husk" } },
	async ($, on) => {
		const toasts: string[] = [];
		let runs = 0;
		on("session.id", () => ({ value: "s1" }));
		on("session.cwd", () => ({ value: "/repo" }));
		on("session.measure", (_, e) => ({ changed: e.changed }));
		on("process.run", () => {
			runs++;
			return ran(0, "");
		});
		on("ui.toast", (_, e) => {
			toasts.push(e.text);
			return { value: undefined };
		});
		await $.session.measure({ ...MEASURE, changed: ["cost"] });
		expect(runs).toBe(0);
		expect(toasts).toEqual(["HUSK: usage not recorded: husk is not an absolute path"]);
	},
);

test("nothing is recorded without limits or when only the context moved", async ($, on) => {
	let runs = 0;
	on("session.measure", (_, e) => ({ changed: e.changed }));
	on("process.run", () => {
		runs++;
		return ran(0, "");
	});
	await $.session.measure({ ...MEASURE, changed: ["context"] });
	await $.session.measure({ ...MEASURE, rateLimits: [], changed: ["cost"] });
	expect(runs).toBe(0);
});

test(
	"recent sessions join the context, the current one excluded",
	{ options: OPTIONS },
	async ($, on) => {
		let argv: readonly string[] = [];
		on("session.id", () => ({ value: "s1" }));
		on("prompt.context", (_, e) => ({ blocks: e.blocks }));
		on("process.run", (_, e) => {
			argv = e.argv;
			return ran(0, "## Fix login\n");
		});
		const { blocks } = await $.prompt.context({ blocks: [BASE_BLOCK] });
		expect(argv).toEqual(["/bin/husk-collector", "context", "--session-id", "s1"]);
		expect(blocks).toEqual([BASE_BLOCK, { name: "huskRecentSessions", text: "## Fix login" }]);
	},
);

test(
	"a failing collector leaves the context as it was and says so once",
	{ options: OPTIONS },
	async ($, on) => {
		const toasts: string[] = [];
		on("session.id", () => ({ value: "s1" }));
		on("prompt.context", (_, e) => ({ blocks: e.blocks }));
		on("process.run", () => ran(1, "", "server unreachable"));
		on("ui.toast", (_, e) => {
			toasts.push(e.text);
			return { value: undefined };
		});
		for (let i = 0; i < 2; i++) {
			expect((await $.prompt.context({ blocks: [BASE_BLOCK] })).blocks).toEqual([BASE_BLOCK]);
		}
		expect(toasts).toEqual(["HUSK: recent sessions not loaded: server unreachable"]);
	},
);

test(
	"recent sessions can be turned off",
	{ options: { ...OPTIONS, recent_sessions: false } },
	async ($, on) => {
		on("prompt.context", (_, e) => ({ blocks: e.blocks }));
		expect((await $.prompt.context({ blocks: [BASE_BLOCK] })).blocks).toEqual([BASE_BLOCK]);
	},
);
