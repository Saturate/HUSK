export const SESSION_RANGES = ["today", "7d", "30d", "all"] as const;
export type SessionRange = (typeof SESSION_RANGES)[number];

export const SESSION_GROUPINGS = ["none", "day", "project", "agent"] as const;
export type SessionGrouping = (typeof SESSION_GROUPINGS)[number];

const DAY_MS = 86_400_000;
const RANGE_DAYS: Record<"7d" | "30d", number> = { "7d": 7, "30d": 30 };

/** ISO start of a range chip; "today" means since local midnight. */
export function rangeStart(range: SessionRange, now: Date = new Date()): string | undefined {
	if (range === "all") return undefined;
	if (range === "today") {
		return new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
	}
	return new Date(now.getTime() - RANGE_DAYS[range] * DAY_MS).toISOString();
}

export function sessionDurationMs(row: {
	started_at: string;
	ended_at: string | null;
	last_activity_at: string;
}): number {
	const end = row.ended_at ?? row.last_activity_at;
	return Math.max(0, Date.parse(end) - Date.parse(row.started_at));
}

/** Wall-clock length in its two largest units: 340ms, 42s, 12m, 1h 05m, 2d 3h. */
export function formatElapsed(ms: number): string {
	if (ms <= 0) return "0s";
	if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
	const s = Math.floor(ms / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m`;
	const h = Math.floor(m / 60);
	if (h < 24) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
	return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** Time since something happened, in whole seconds, never negative. */
export function formatAgo(ms: number): string {
	return `${formatElapsed(Math.floor(ms / 1000) * 1000)} ago`;
}

/** Activity this recent means the agent is still working (the live board uses the same rule). */
export const WORKING_WINDOW_MS = 2 * 60_000;

export function isWorking(
	row: { status: string; last_activity_at: string },
	now: number = Date.now(),
): boolean {
	return row.status === "active" && now - Date.parse(row.last_activity_at) < WORKING_WINDOW_MS;
}

export const NO_PROJECT = "(no project)";

interface Groupable {
	agent_type: string | null;
	project: string | null;
	started_at: string;
	total_cost_usd: number;
}

export interface SessionGroup<T> {
	key: string;
	rows: T[];
	cost: number;
}

function groupKey(row: Groupable, by: SessionGrouping): string {
	switch (by) {
		case "none":
			return "all";
		case "day":
			return new Date(row.started_at).toLocaleDateString("en-CA");
		case "project":
			return row.project ?? NO_PROJECT;
		case "agent":
			return row.agent_type ?? "unknown";
	}
}

/** Groups in order of first appearance, so a newest-first list stays newest-first. */
export function groupSessions<T extends Groupable>(
	rows: T[],
	by: SessionGrouping,
): SessionGroup<T>[] {
	const groups = new Map<string, SessionGroup<T>>();
	for (const row of rows) {
		const key = groupKey(row, by);
		const group = groups.get(key) ?? { key, rows: [], cost: 0 };
		group.rows.push(row);
		group.cost += row.total_cost_usd;
		groups.set(key, group);
	}
	return [...groups.values()];
}

const STANDARD_WINDOW = 200_000;
const LARGE_WINDOW = 1_000_000;

/**
 * The context window a session most likely runs in: 1M for models marked
 * [1m] or once a turn has gone past 200K, else 200K. An estimate; agents do
 * not report their window.
 */
export function contextWindow(model: string | null, tokens: number): number {
	if (model?.toLowerCase().includes("[1m]") || tokens > STANDARD_WINDOW) return LARGE_WINDOW;
	return STANDARD_WINDOW;
}
