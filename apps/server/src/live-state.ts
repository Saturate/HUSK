import type { LiveState } from "@husk/contracts";

/** Activity this recent means the agent is working (the session list uses the same window). */
export const WORKING_WINDOW_MS = 2 * 60_000;
/** After this long without activity a session counts as done, even before the idle sweep ends it. */
export const IDLE_LIMIT_MS = 30 * 60_000;
/** A reply younger than this may still be followed by a tool call in the same turn. */
export const REPLY_SETTLE_MS = 10_000;

export function deriveLiveState(
	s: { status: string; latest: { kind: string; at: string } | null },
	now: number = Date.now(),
): LiveState {
	if (s.status !== "active" || !s.latest) return "done";
	const age = now - Date.parse(s.latest.at);
	if (age >= IDLE_LIMIT_MS) return "done";
	if (s.latest.kind === "permission") return "needs_you";
	if (s.latest.kind === "reply" && age >= REPLY_SETTLE_MS) return "needs_you";
	return age < WORKING_WINDOW_MS ? "working" : "idle";
}
