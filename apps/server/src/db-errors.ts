/** The row is already stored (unique constraint): a resend, not a failure. */
export function isUniqueViolation(err: unknown): boolean {
	if (typeof err === "object" && err !== null && "code" in err && typeof err.code === "string") {
		if (err.code === "23505" || err.code.startsWith("SQLITE_CONSTRAINT_UNIQUE")) return true;
		if (err.code.startsWith("SQLITE_CONSTRAINT_PRIMARYKEY")) return true;
	}
	const message = err instanceof Error ? err.message : String(err);
	return /UNIQUE constraint failed|duplicate key value/i.test(message);
}

/**
 * Whether a storage error is worth retrying the whole request for (lock
 * contention, a dropped connection) rather than a problem with one record.
 * Ingest skips records that fail for the second kind, and fails the request
 * for the first, so the sender's retry gets another go.
 */
export function isTransientDbError(err: unknown): boolean {
	if (typeof err === "object" && err !== null && "code" in err && typeof err.code === "string") {
		const code = err.code;
		// Postgres: connection exceptions (08xxx), serialization failure, deadlock,
		// shutdown, too many connections. SQLite: busy / locked.
		if (/^08/.test(code)) return true;
		if (["40001", "40P01", "57P01", "57P02", "57P03", "53300"].includes(code)) return true;
		if (/^SQLITE_(BUSY|LOCKED)/.test(code)) return true;
		if (["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE"].includes(code)) return true;
		// postgres.js reports a lost connection with its own codes, not SQLSTATE.
		if (
			["CONNECTION_CLOSED", "CONNECTION_ENDED", "CONNECTION_DESTROYED", "CONNECT_TIMEOUT"].includes(
				code,
			)
		) {
			return true;
		}
	}
	const message = err instanceof Error ? err.message : String(err);
	return /database is locked|database is busy|connection (terminated|refused|reset)|ECONNRESET|ECONNREFUSED/i.test(
		message,
	);
}
