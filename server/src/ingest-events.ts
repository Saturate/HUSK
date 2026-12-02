import { getLogger } from "@logtape/logtape";
import type { Context } from "hono";
import { z } from "zod";
import type { AppEnv } from "./env.js";
import { parseEvents } from "./parsers/index.js";
import { type RawEvent, commitArchive, selectFresh } from "./raw-archive.js";
import { getTelemetryProviderOrNull } from "./telemetry.js";

const log = getLogger(["husk", "ingest-events"]);

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_EVENTS = 5000;
// A single transcript line can hold a large tool output; bigger ones arrive as
// separate blob uploads instead.
const MAX_LINE_BYTES = 8 * 1024 * 1024;

const shortText = z.string().min(1).max(256);

const eventSchema = z.object({
	source: z
		.string()
		.min(1)
		.max(64)
		.regex(/^[a-z0-9][a-z0-9._-]*$/),
	file: z.string().min(1).max(1024),
	offset: z.number().int().nonnegative(),
	project: z
		.object({
			cwd: z.string().max(4096).nullish(),
			git_remote: z.string().max(1024).nullish(),
			git_branch: z.string().max(512).nullish(),
		})
		.nullish(),
	line: z.string().max(MAX_LINE_BYTES),
});

const batchSchema = z.object({
	collector_version: z.string().max(64).optional(),
	host: shortText,
	events: z.array(eventSchema).max(MAX_EVENTS),
});

/**
 * Raw session-log events from husk-collector. Every event is archived; events
 * with a parser for their source also become traces and spans.
 */
export async function handleEventsIngest(c: Context<AppEnv>) {
	const apiKey = c.get("apiKey");
	const declared = Number(c.req.header("Content-Length") ?? 0);
	if (declared > MAX_BODY_BYTES) return c.json({ error: "Payload too large" }, 413);

	const text = await c.req.text();
	if (text.length > MAX_BODY_BYTES) return c.json({ error: "Payload too large" }, 413);

	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		return c.json({ error: "Invalid JSON in request body." }, 400);
	}
	const parsed = batchSchema.safeParse(body);
	if (!parsed.success) return c.json({ error: parsed.error.message }, 400);

	const { host, events } = parsed.data;
	const raw: RawEvent[] = events.map((e) => ({ ...e, host }));
	const fresh = selectFresh(apiKey.user_id, raw);

	// Parse before archiving: archiving moves the cursor, and a resend after a
	// failed parse would otherwise be dropped as a duplicate. Parsing is
	// idempotent, so a concurrent resend parsing the same lines is harmless.
	let spans = 0;
	let traces = 0;
	const provider = getTelemetryProviderOrNull();
	if (provider && fresh.length > 0) {
		const result = await parseEvents(fresh, { provider, apiKeyId: apiKey.id });
		spans = result.spans;
		traces = result.traces;
	}
	const accepted = commitArchive(apiKey.user_id, fresh);

	if (accepted.length > 0) {
		log.info("Events: {accepted} new of {received} from {host} -> {spans} spans", {
			accepted: accepted.length,
			received: events.length,
			host,
			spans,
		});
	}

	return c.json({
		received: events.length,
		accepted: accepted.length,
		duplicates: events.length - accepted.length,
		spans,
		traces,
	});
}
