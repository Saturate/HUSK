const WAIT_AMBER = [0xe6, 0x9f, 0x00] as const;
const WAIT_RED = [0xd5, 0x5e, 0x00] as const;
const TINT_FROM_MS = 10 * 60_000;
const TINT_TO_MS = 20 * 60_000;

function pad(n: number): string {
	return String(n).padStart(2, "0");
}

/** Elapsed time as a clock: "04:12", or "1:02:03" past an hour. */
export function stopwatch(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`;
}

/** Amber while a wait is fresh, sliding to vermillion between 10 and 20 minutes. */
export function waitTint(ms: number): string {
	const t = Math.min(1, Math.max(0, (ms - TINT_FROM_MS) / (TINT_TO_MS - TINT_FROM_MS)));
	return `#${WAIT_AMBER.map((a, i) =>
		Math.round(a + ((WAIT_RED[i] ?? a) - a) * t)
			.toString(16)
			.padStart(2, "0"),
	).join("")}`;
}

/** The board's one-line answer to "does anything need me?". `count` is set when it does. */
export function boardHeadline(counts: { needs_you: number; working: number }): {
	count: number | null;
	text: string;
} {
	if (counts.needs_you > 0)
		return {
			count: counts.needs_you,
			text: counts.needs_you === 1 ? "agent needs you" : "agents need you",
		};
	if (counts.working > 0) return { count: null, text: `All clear. ${counts.working} working.` };
	return { count: null, text: "All quiet." };
}

/** Sort comparator: the session idle the longest first. */
export function byOldestWait(a: { last_activity_at: string }, b: { last_activity_at: string }) {
	return a.last_activity_at.localeCompare(b.last_activity_at);
}
