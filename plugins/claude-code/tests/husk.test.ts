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
