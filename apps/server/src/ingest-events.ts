import { MAX_EVENTS_BODY_BYTES, ingestEventsBatchSchema } from "@husk/contracts";
import { getLogger } from "@logtape/logtape";
import type { Context } from "hono";
import type { AppEnv } from "./env.js";
import { parseEvents } from "./parsers/index.js";
import { type RawEvent, commitArchive, selectFresh } from "./raw-archive.js";
import { getTelemetryProviderOrNull } from "./telemetry.js";
import { ingestForUser } from "./user-ingests.js";

const log = getLogger(["husk", "ingest-events"]);

/**
 * Raw session-log events from husk-collector. Every event is archived; events
 * with a parser for their source also become traces and spans.
 */
export async function handleEventsIngest(c: Context<AppEnv>) {
	const apiKey = c.get("apiKey");
	const declared = Number(c.req.header("Content-Length") ?? 0);
	if (declared > MAX_EVENTS_BODY_BYTES) return c.json({ error: "Payload too large" }, 413);

	const text = await c.req.text();
	if (text.length > MAX_EVENTS_BODY_BYTES) return c.json({ error: "Payload too large" }, 413);

	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		return c.json({ error: "Invalid JSON in request body." }, 400);
	}
	const parsed = ingestEventsBatchSchema.safeParse(body);
	if (!parsed.success) return c.json({ error: parsed.error.message }, 400);

	const { host, events } = parsed.data;
	const raw: RawEvent[] = events.map((e) => ({ ...e, host }));
	const fresh = selectFresh(apiKey.user_id, raw);

	// Parse before archiving: archiving moves the cursor, and a resend after a
	// failed parse would otherwise be dropped as a duplicate. Parsing is
	// idempotent, so a concurrent resend parsing the same lines is harmless.
	let spans = 0;
	let traces = 0;
	let rejected = 0;
	const provider = getTelemetryProviderOrNull();
	const ingest = await ingestForUser(apiKey.user_id, async () => {
		if (provider && fresh.length > 0) {
			const result = await parseEvents(fresh, { provider, apiKeyId: apiKey.id });
			spans = result.spans;
			traces = result.traces;
			rejected = result.rejected;
		}
		return commitArchive(apiKey.user_id, fresh);
	});
	if (!ingest.ok) return c.json({ error: "User no longer exists." }, 401);
	const accepted = ingest.value;

	if (accepted.length > 0) {
		log.info("Events: {accepted} new of {received} from {host} -> {spans} spans", {
			accepted: accepted.length,
			received: events.length,
			host,
			spans,
		});
	}

	if (rejected > 0) {
		log.warn("{rejected} events from {host} archived only: their sessions belong to another user", {
			rejected,
			host,
		});
	}

	return c.json({
		received: events.length,
		accepted: accepted.length,
		duplicates: events.length - accepted.length,
		spans,
		traces,
		rejected,
	});
}
