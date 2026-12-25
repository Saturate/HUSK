import type { RateLimit } from "@husk/contracts";

const HOUR_MS = 3_600_000;
/** Samples older than this are shown as an estimate. */
export const STALE_AFTER_MS = 15 * 60_000;
/** The burn rate looks at this much recent history in the current window. */
const RATE_LOOKBACK_MS = HOUR_MS;
const MIN_RATE_SPAN_MS = 5 * 60_000;
/** Samples whose reset times differ by less than this belong to the same window. */
const SAME_WINDOW_MS = 60_000;

const WINDOW_LENGTH_MS: Record<string, number> = {
	five_hour: 5 * HOUR_MS,
	seven_day: 7 * 24 * HOUR_MS,
};

export interface UsageSummary {
	usedPercent: number;
	leftPercent: number;
	resetsAt: number | null;
	resetsInMs: number | null;
	/** Percentage points per hour, or null when it cannot be told. */
	burnPerHour: number | null;
	projectedLimitAt: number | null;
	hitsBeforeReset: boolean | null;
	lastSeenAt: number;
	stale: boolean;
	/** The reset time passed after the last sample, so usage started over. */
	windowReset: boolean;
}

function resetOf(r: RateLimit): number | null {
	return r.resets_at ? Date.parse(r.resets_at) : null;
}

/** History is cached longer and can lag behind the newest known limit. */
export function withLatest(history: RateLimit[], limit: RateLimit): RateLimit[] {
	const last = history[history.length - 1];
	return last && Date.parse(last.observed_at) >= Date.parse(limit.observed_at)
		? history
		: [...history, limit];
}

/** Current state, burn rate and projection for one agent and window; samples oldest first. */
export function usageSummary(samples: RateLimit[], now: number): UsageSummary | null {
	const latest = samples[samples.length - 1];
	if (!latest) return null;
	const lastSeenAt = Date.parse(latest.observed_at);
	const resetsAt = resetOf(latest);
	const base = { lastSeenAt, stale: now - lastSeenAt > STALE_AFTER_MS };

	if (resetsAt !== null && now >= resetsAt) {
		return {
			...base,
			usedPercent: 0,
			leftPercent: 100,
			resetsAt: null,
			resetsInMs: null,
			burnPerHour: null,
			projectedLimitAt: null,
			hitsBeforeReset: null,
			windowReset: true,
		};
	}

	const current = samples.filter((r) => {
		const reset = resetOf(r);
		return resetsAt === null
			? reset === null
			: reset !== null && Math.abs(reset - resetsAt) < SAME_WINDOW_MS;
	});
	const recent = current.filter((r) => lastSeenAt - Date.parse(r.observed_at) <= RATE_LOOKBACK_MS);
	const first = recent[0];
	let burnPerHour: number | null = null;
	if (first && lastSeenAt - Date.parse(first.observed_at) >= MIN_RATE_SPAN_MS) {
		burnPerHour =
			(latest.used_percent - first.used_percent) /
			((lastSeenAt - Date.parse(first.observed_at)) / HOUR_MS);
	} else {
		const length = WINDOW_LENGTH_MS[latest.window];
		if (length && resetsAt !== null) {
			const opened = resetsAt - length;
			if (lastSeenAt > opened)
				burnPerHour = latest.used_percent / ((lastSeenAt - opened) / HOUR_MS);
		}
	}

	const projectedLimitAt =
		burnPerHour !== null && burnPerHour > 0
			? Math.round(lastSeenAt + ((100 - latest.used_percent) / burnPerHour) * HOUR_MS)
			: null;

	return {
		...base,
		usedPercent: latest.used_percent,
		leftPercent: Math.max(0, 100 - latest.used_percent),
		resetsAt,
		resetsInMs: resetsAt === null ? null : resetsAt - now,
		burnPerHour,
		projectedLimitAt,
		hitsBeforeReset:
			projectedLimitAt === null || resetsAt === null ? null : projectedLimitAt < resetsAt,
		windowReset: false,
	};
}
