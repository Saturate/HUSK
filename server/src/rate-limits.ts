import { getDb } from "./db.js";

/**
 * Subscription usage windows the tools report: Claude Code through its
 * status line, Codex inline in its rollouts. One row per window per sample.
 */

export type RateLimitWindow = "five_hour" | "seven_day" | "spend" | `${number}m`;

export interface RateLimitSample {
	apiKeyId: string;
	agent: string;
	sessionId: string | null;
	window: RateLimitWindow;
	usedPercent: number;
	/** Epoch seconds, as both tools report it. */
	resetsAt: number | null;
	usedUsd?: number | null;
	limitUsd?: number | null;
	observedAt: string;
}

export interface LatestRateLimit {
	agent: string;
	window: string;
	used_percent: number;
	resets_at: string | null;
	used_usd: number | null;
	limit_usd: number | null;
	observed_at: string;
}

export function windowForMinutes(minutes: number): RateLimitWindow {
	if (minutes === 300) return "five_hour";
	if (minutes === 10080) return "seven_day";
	return `${minutes}m`;
}

export function recordRateLimit(s: RateLimitSample): void {
	const dedupeKey = new Bun.CryptoHasher("sha256")
		.update([s.apiKeyId, s.agent, s.sessionId ?? "", s.window, s.observedAt].join("\u0000"))
		.digest("hex");
	getDb()
		.query(
			`INSERT OR IGNORE INTO rate_limit_samples
				(id, dedupe_key, api_key_id, agent, session_id, window, used_percent, resets_at, used_usd, limit_usd, observed_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			crypto.randomUUID(),
			dedupeKey,
			s.apiKeyId,
			s.agent,
			s.sessionId,
			s.window,
			s.usedPercent,
			s.resetsAt === null ? null : new Date(s.resetsAt * 1000).toISOString(),
			s.usedUsd ?? null,
			s.limitUsd ?? null,
			s.observedAt,
		);
}

/** The newest sample per (agent, window) across all of a user's keys. */
export function latestRateLimits(userId: string): LatestRateLimit[] {
	return getDb()
		.query<LatestRateLimit, [string]>(
			`SELECT agent, window, used_percent, resets_at, used_usd, limit_usd, observed_at
			 FROM (
				SELECT r.*, ROW_NUMBER() OVER (
					PARTITION BY r.agent, r.window ORDER BY r.observed_at DESC
				) AS rn
				FROM rate_limit_samples r
				JOIN api_keys k ON k.id = r.api_key_id
				WHERE k.user_id = ?
			 )
			 WHERE rn = 1
			 ORDER BY agent, window`,
		)
		.all(userId);
}
