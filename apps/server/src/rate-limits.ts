import type { RateLimit } from "@husk/contracts";
import { getDb } from "./db.js";
import { rateLimitKey } from "./rate-limit-keys.js";

/**
 * Subscription usage windows the tools report: Claude Code through its
 * usage mod, Codex inline in its rollouts. One row per window per sample.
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

export function windowForMinutes(minutes: number): RateLimitWindow {
	if (minutes === 300) return "five_hour";
	if (minutes === 10080) return "seven_day";
	return `${minutes}m`;
}

export function recordRateLimit(s: RateLimitSample): void {
	const owner = getDb()
		.query<{ user_id: string }, [string]>("SELECT user_id FROM api_keys WHERE id = ?")
		.get(s.apiKeyId);
	const dedupeKey = rateLimitKey({ ...s, ownerId: owner?.user_id ?? s.apiKeyId });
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
export function latestRateLimits(userId: string): RateLimit[] {
	return getDb()
		.query<RateLimit, [string]>(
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

const HISTORY_LIMIT = 5000;

/** The newest samples of one agent and window across a user's keys, oldest first. */
export function rateLimitHistory(
	userId: string,
	agent: string,
	window: string,
	from: string | undefined,
): RateLimit[] {
	return getDb()
		.query<RateLimit, [string, string, string, string, number]>(
			`SELECT * FROM (
				SELECT r.agent, r.window, r.used_percent, r.resets_at, r.used_usd, r.limit_usd, r.observed_at
				FROM rate_limit_samples r
				JOIN api_keys k ON k.id = r.api_key_id
				WHERE k.user_id = ? AND r.agent = ? AND r.window = ? AND r.observed_at >= ?
				ORDER BY r.observed_at DESC
				LIMIT ?
			 ) ORDER BY observed_at ASC`,
		)
		.all(userId, agent, window, from ?? "", HISTORY_LIMIT);
}
