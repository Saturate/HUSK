import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { getDb } from "./db.js";

/**
 * Append-only archive of every raw event the collectors send, so parsers can
 * be added or fixed later and re-run over history (`husk reparse`).
 *
 * Layout: <raw dir>/<user>/<source>/<stream hash>.jsonl.zst. Each accepted
 * batch is appended as one zstd frame; concatenated frames decompress as one
 * stream. Paths are built from hashes only, never from client-supplied names.
 */

export interface RawEvent {
	source: string;
	host: string;
	file: string;
	offset: number;
	project?: { cwd?: string | null; git_remote?: string | null; git_branch?: string | null } | null;
	line: string;
}

export interface ArchivedLine {
	offset: number;
	received_at: string;
	project: RawEvent["project"];
	line: string;
}

export function rawArchiveDir(): string {
	if (process.env.HUSK_RAW_DIR) return process.env.HUSK_RAW_DIR;
	const dbPath = process.env.HUSK_DB_PATH ?? "data/husk.db";
	return join(dirname(dbPath), "raw");
}

function sha(input: string): string {
	return new Bun.CryptoHasher("sha256").update(input).digest("hex");
}

interface StreamRow {
	id: string;
	archive_path: string;
	last_offset: number;
}

type StreamKey = Pick<RawEvent, "source" | "host" | "file">;

function streamKey(e: StreamKey): string {
	return `${e.source}\u0000${e.host}\u0000${e.file}`;
}

/**
 * Archive events for one user. Returns the events that were new (in input
 * order); resends at or below a stream's cursor are dropped.
 */
export function archiveEvents(userId: string, events: RawEvent[]): RawEvent[] {
	const db = getDb();
	const baseDir = rawArchiveDir();
	const receivedAt = new Date().toISOString();

	const byStream = new Map<string, RawEvent[]>();
	for (const e of events) {
		const key = streamKey(e);
		const list = byStream.get(key) ?? [];
		list.push(e);
		byStream.set(key, list);
	}

	const accepted = new Set<RawEvent>();

	for (const streamEvents of byStream.values()) {
		const first = streamEvents[0];
		if (!first) continue;
		streamEvents.sort((a, b) => a.offset - b.offset);

		let stream = db
			.query<StreamRow, [string, string, string, string]>(
				"SELECT id, archive_path, last_offset FROM raw_streams WHERE user_id = ? AND source = ? AND host = ? AND file = ?",
			)
			.get(userId, first.source, first.host, first.file);

		let cursor = stream?.last_offset ?? -1;
		const fresh: RawEvent[] = [];
		for (const e of streamEvents) {
			if (e.offset > cursor) {
				fresh.push(e);
				cursor = e.offset;
			}
		}
		if (fresh.length === 0) continue;

		const relPath =
			stream?.archive_path ??
			join(
				sha(userId).slice(0, 16),
				first.source.replace(/[^a-z0-9_-]/gi, "_"),
				`${sha(streamKey(first))}.jsonl.zst`,
			);
		const absPath = join(baseDir, relPath);
		mkdirSync(dirname(absPath), { recursive: true });

		const payload = fresh
			.map((e) =>
				JSON.stringify({
					offset: e.offset,
					received_at: receivedAt,
					project: e.project ?? null,
					line: e.line,
				} satisfies ArchivedLine),
			)
			.join("\n");
		const frame = Bun.zstdCompressSync(`${payload}\n`);
		// Disk first, then cursor: a crash in between means a resend is accepted
		// again (duplicate raw line), never a lost one.
		appendFileSync(absPath, frame);

		if (!stream) {
			stream = { id: crypto.randomUUID(), archive_path: relPath, last_offset: cursor };
			db.query(
				`INSERT INTO raw_streams (id, user_id, source, host, file, archive_path, last_offset, lines, archived_bytes)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				stream.id,
				userId,
				first.source,
				first.host,
				first.file,
				relPath,
				cursor,
				fresh.length,
				frame.byteLength,
			);
		} else {
			db.query(
				`UPDATE raw_streams SET last_offset = ?, lines = lines + ?, archived_bytes = archived_bytes + ?,
					updated_at = datetime('now') WHERE id = ?`,
			).run(cursor, fresh.length, frame.byteLength, stream.id);
		}

		for (const e of fresh) accepted.add(e);
	}

	return events.filter((e) => accepted.has(e));
}

/** Read back a stream's archived lines, in order. */
export async function readArchive(relPath: string): Promise<ArchivedLine[]> {
	const bytes = new Uint8Array(await Bun.file(join(rawArchiveDir(), relPath)).arrayBuffer());
	if (bytes.byteLength === 0) return [];
	const text = new TextDecoder().decode(Bun.zstdDecompressSync(bytes));
	const out: ArchivedLine[] = [];
	for (const raw of text.split("\n")) {
		if (!raw) continue;
		const parsed: unknown = JSON.parse(raw);
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"offset" in parsed &&
			typeof parsed.offset === "number" &&
			"line" in parsed &&
			typeof parsed.line === "string" &&
			"received_at" in parsed &&
			typeof parsed.received_at === "string"
		) {
			const project =
				"project" in parsed && typeof parsed.project === "object" && parsed.project !== null
					? { ...parsed.project }
					: null;
			out.push({
				offset: parsed.offset,
				received_at: parsed.received_at,
				project,
				line: parsed.line,
			});
		}
	}
	return out;
}
