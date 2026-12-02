import { getDb } from "./db.js";
import type { TraceRow } from "./telemetry.js";

function ownerOf(apiKeyId: string): string | null {
	const row = getDb()
		.query<{ user_id: string }, [string]>("SELECT user_id FROM api_keys WHERE id = ?")
		.get(apiKeyId);
	return row?.user_id ?? null;
}

/**
 * Trace IDs are derived from session IDs, which travel in plain text through
 * logs and OTel exports. Writes are only allowed by keys of the user who
 * created the trace, so knowing someone's session ID is not enough to write
 * into their trace. Different keys of the same user (collector on two laptops)
 * are allowed.
 */
export function canWriteTrace(trace: Pick<TraceRow, "api_key_id">, apiKeyId: string): boolean {
	if (trace.api_key_id === apiKeyId) return true;
	const owner = ownerOf(trace.api_key_id);
	return owner !== null && owner === ownerOf(apiKeyId);
}
