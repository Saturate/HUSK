import { getDb, initDb, userKeyIds } from "./db.js";
import { parseEvents } from "./parsers/index.js";
import { readArchive } from "./raw-archive.js";
import { getTelemetryProvider, initTelemetry } from "./telemetry.js";

const BATCH_LINES = 2000;

interface Stream {
	user_id: string;
	source: string;
	host: string;
	file: string;
	archive_path: string;
}

export async function reparse(
	source: string,
	mentioning = "",
): Promise<{ files: number; spans: number }> {
	const provider = getTelemetryProvider();
	const streams = getDb()
		.query<Stream, [string]>(
			"SELECT user_id, source, host, file, archive_path FROM raw_streams WHERE source = ? ORDER BY first_seen_at, file",
		)
		.all(source);
	let files = 0;
	let spans = 0;
	for (const stream of streams) {
		const [apiKeyId] = userKeyIds(stream.user_id);
		if (!apiKeyId) continue;
		const lines = await readArchive(stream.archive_path);
		if (!lines.some((l) => l.line.includes(mentioning))) continue;
		files++;
		for (let i = 0; i < lines.length; i += BATCH_LINES) {
			const events = lines.slice(i, i + BATCH_LINES).map((l) => ({
				source: stream.source,
				host: stream.host,
				file: stream.file,
				offset: l.offset,
				project: l.project,
				line: l.line,
			}));
			spans += (await parseEvents(events, { provider, apiKeyId })).spans;
		}
	}
	return { files, spans };
}

if (import.meta.main) {
	const [, , source, mentioning] = process.argv;
	if (!source) {
		console.error("usage: bun run src/reparse.ts <source> [only files mentioning this text]");
		process.exit(2);
	}
	initDb();
	await initTelemetry();
	const { files, spans } = await reparse(source, mentioning);
	console.log(`${source}: ${files} files read again, ${spans} spans written`);
	process.exit(0);
}
