import { getLogger } from "@logtape/logtape";
import { z } from "zod";
import { isTransientDbError } from "../db-errors.js";
import { type RateLimitWindow, recordRateLimit } from "../rate-limits.js";
import type { EventParser } from "./index.js";

const log = getLogger(["husk", "parser", "claude-statusline"]);

/** Lines written by `husk-collector statusline`: `{observed_at, status}`. */
const usage = z
	.looseObject({
		used_percentage: z.number(),
		resets_at: z.number().int().nullish(),
		used_usd: z.number().nullish(),
		limit_usd: z.number().nullish(),
	})
	.optional()
	.catch(undefined);

const lineSchema = z.looseObject({
	observed_at: z.number().int().positive(),
	status: z.looseObject({
		session_id: z.string().optional(),
		rate_limits: z
			.looseObject({ five_hour: usage, seven_day: usage, spend_limit: usage })
			.optional(),
	}),
});

export const parseClaudeStatusline: EventParser = async (events, { apiKeyId }) => {
	for (const event of events) {
		try {
			const parsed = lineSchema.safeParse(JSON.parse(event.line));
			if (!parsed.success) continue;
			const { observed_at, status } = parsed.data;
			const limits = status.rate_limits;
			if (!limits) continue;
			const windows: [RateLimitWindow, typeof limits.five_hour][] = [
				["five_hour", limits.five_hour],
				["seven_day", limits.seven_day],
				["spend", limits.spend_limit],
			];
			for (const [window, w] of windows) {
				if (!w) continue;
				recordRateLimit({
					apiKeyId,
					agent: "claude-code",
					sessionId: status.session_id ?? null,
					window,
					usedPercent: w.used_percentage,
					resetsAt: w.resets_at ?? null,
					usedUsd: w.used_usd ?? null,
					limitUsd: w.limit_usd ?? null,
					observedAt: new Date(observed_at).toISOString(),
				});
			}
		} catch (err) {
			if (isTransientDbError(err)) throw err;
			log.warn("status line sample at {file}:{offset} skipped: {error}", {
				file: event.file,
				offset: event.offset,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}
	return { spans: 0, traces: 0 };
};
