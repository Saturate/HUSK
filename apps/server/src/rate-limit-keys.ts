import type { Database } from "bun:sqlite";

export function rateLimitKey(sample: {
	ownerId: string;
	agent: string;
	sessionId: string | null;
	window: string;
	observedAt: string;
}): string {
	const { ownerId, agent, sessionId, window, observedAt } = sample;
	return new Bun.CryptoHasher("sha256")
		.update([ownerId, agent, sessionId ?? "", window, observedAt].join("\u0000"))
		.digest("hex");
}

interface StoredSample {
	id: string;
	user_id: string;
	agent: string;
	session_id: string | null;
	window: string;
	observed_at: string;
	reading: string;
}

const MIGRATION = "rate_limit_keys";

export function migrateRateLimitKeys(db: Database): void {
	db.transaction(() => {
		if (db.query("SELECT 1 FROM config WHERE key = ?").get(MIGRATION)) return;
		const samples = db
			.query<StoredSample, []>(
				`SELECT r.id, k.user_id, r.agent, r.session_id, r.window, r.observed_at,
					json_array(r.used_percent, r.resets_at, r.used_usd, r.limit_usd) AS reading
				 FROM rate_limit_samples r JOIN api_keys k ON k.id = r.api_key_id
				 ORDER BY r.rowid`,
			)
			.all();
		const rekey = db.query("UPDATE rate_limit_samples SET dedupe_key = ? WHERE id = ?");
		const remove = db.query("DELETE FROM rate_limit_samples WHERE id = ?");
		const kept = new Map<string, string>();
		for (const s of samples) {
			const key = rateLimitKey({
				ownerId: s.user_id,
				agent: s.agent,
				sessionId: s.session_id,
				window: s.window,
				observedAt: s.observed_at,
			});
			const reading = kept.get(key);
			if (reading === undefined) {
				rekey.run(key, s.id);
				kept.set(key, s.reading);
			} else if (reading === s.reading) {
				remove.run(s.id);
			}
		}
		db.query("INSERT INTO config (key, value) VALUES (?, 'user')").run(MIGRATION);
	})();
}
