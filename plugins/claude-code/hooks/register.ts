import type {
	EngineInterface,
	PluginOptions,
	Register,
	SessionMeasureInput,
	SessionRateLimit,
} from "claude-code";

const TIMEOUT_MS = 5000;

function toUsageWindow(limit: SessionRateLimit) {
	const resetsAtMs = limit.resetsAt === undefined ? Number.NaN : Date.parse(limit.resetsAt);
	return {
		used_percentage: limit.percentUsed,
		resets_at: Number.isNaN(resetsAtMs) ? null : Math.floor(resetsAtMs / 1000),
	};
}

function toUsageSample(sessionId: string, cwd: string, e: SessionMeasureInput) {
	return JSON.stringify({
		session_id: sessionId,
		workspace: { current_dir: cwd },
		cost: { total_cost_usd: e.cost?.usd ?? null },
		rate_limits: Object.fromEntries(e.rateLimits.map((l) => [l.kind, toUsageWindow(l)])),
	});
}

function toAbsolutePath(path: string, home: string): string {
	const expanded = path === "~" || path.startsWith("~/") ? `${home}${path.slice(1)}` : path;
	if (!expanded.startsWith("/")) throw new Error(`${path} is not an absolute path`);
	return expanded;
}

async function runCollector(
	$: EngineInterface,
	options: PluginOptions,
	args: string[],
	stdin?: string,
): Promise<string> {
	const collectorPath = String(options.collector_path ?? "") || "~/.husk/bin/husk-collector";
	const configuredHome = String(options.husk_home ?? "");
	const usesHome = [collectorPath, configuredHome].some((p) => p.startsWith("~"));
	const home = usesHome ? ((await $.env.get("HOME")) ?? "") : "";
	const path = toAbsolutePath(collectorPath, home);
	const huskHome = configuredHome && toAbsolutePath(configuredHome, home);
	const { exitCode, stdout, stderr } = await $.process.run([path, ...args], {
		env: huskHome ? { HUSK_HOME: huskHome } : {},
		stdin,
		timeoutMs: TIMEOUT_MS,
	});
	if (exitCode !== 0) throw new Error(stderr.trim() || `exit code ${exitCode}`);
	return stdout;
}

const reported = new Set<string>();

function reportOnce($: EngineInterface, what: string, error: unknown) {
	if (reported.has(what)) return;
	reported.add(what);
	$.ui.toast(`HUSK: ${what}: ${error instanceof Error ? error.message : String(error)}`);
}

export const register: Register = (on, options) => {
	on("session.measure", async ($, e, next) => {
		const result = await next(e);
		const hasNewFigures = e.changed.includes("rateLimits") || e.changed.includes("cost");
		if (e.rateLimits.length === 0 || !hasNewFigures) return result;
		try {
			const sample = toUsageSample(await $.session.id(), await $.session.cwd(), e);
			await runCollector($, options, ["record-usage"], sample);
		} catch (error) {
			reportOnce($, "usage not recorded", error);
		}
		return result;
	});

	if (options.recent_sessions === false) return;

	on("prompt.context", async ($, e, next) => {
		const result = await next(e);
		try {
			const args = ["context", "--session-id", await $.session.id()];
			const text = (await runCollector($, options, args)).trim();
			if (!text) return result;
			return { ...result, blocks: [...result.blocks, { name: "huskRecentSessions", text }] };
		} catch (error) {
			reportOnce($, "recent sessions not loaded", error);
			return result;
		}
	});
};
