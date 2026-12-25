import { appendFileSync, existsSync, mkdirSync, statSync, truncateSync } from "node:fs";
import { dirname, join } from "node:path";
import { getDb } from "./db.js";

/**
 * Append-only archive of every raw event the collectors send, so parsers can
 * be added or fixed later and re-run over history (`bun run src/reparse.ts <source>`).
 *
 * Layout: <raw dir>/<user>/<source>/<stream hash>.jsonl.zst. Each accepted
 * batch is appended as one length-prefixed zstd frame, so a frame torn by a
 * crash can be found and dropped without losing the rest of the file. Paths
 * are built from hashes only, never from client-supplied names.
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

export function rawUserDir(userId: string): string {
	return sha(userId).slice(0, 16);
}

interface StreamRow {
	id: string;
	archive_path: string;
	last_offset: number;
	archived_bytes: number;
}

type StreamKey = Pick<RawEvent, "source" | "host" | "file">;

function streamKey(e: StreamKey): string {
	return `${e.source}\u0000${e.host}\u0000${e.file}`;
}

/**
 * Archive events for one user. Returns the events that were new (in input
 * order); resends at or below a stream's cursor are dropped.
 */
function groupByStream(events: RawEvent[]): RawEvent[][] {
	const byStream = new Map<string, RawEvent[]>();
	for (const e of events) {
		const key = streamKey(e);
		const list = byStream.get(key) ?? [];
		list.push(e);
		byStream.set(key, list);
	}
	return [...byStream.values()].map((list) => list.sort((a, b) => a.offset - b.offset));
}

function findStream(userId: string, e: StreamKey): StreamRow | null {
	return getDb()
		.query<StreamRow, [string, string, string, string]>(
			"SELECT id, archive_path, last_offset, archived_bytes FROM raw_streams WHERE user_id = ? AND source = ? AND host = ? AND file = ?",
		)
		.get(userId, e.source, e.host, e.file);
}

/** Events past each stream's cursor, in input order. Reads only; nothing is committed. */
export function selectFresh(userId: string, events: RawEvent[]): RawEvent[] {
	const fresh = new Set<RawEvent>();
	for (const streamEvents of groupByStream(events)) {
		const first = streamEvents[0];
		if (!first) continue;
		let cursor = findStream(userId, first)?.last_offset ?? -1;
		for (const e of streamEvents) {
			if (e.offset > cursor) {
				fresh.add(e);
				cursor = e.offset;
			}
		}
	}
	return events.filter((e) => fresh.has(e));
}

/** Each frame is a 4-byte little-endian length followed by one zstd frame. */
function encodeFrame(payload: string): Uint8Array {
	const frame = Bun.zstdCompressSync(payload);
	const out = new Uint8Array(4 + frame.byteLength);
	new DataView(out.buffer).setUint32(0, frame.byteLength, true);
	out.set(frame, 4);
	return out;
}

/**
 * Append events to their streams' archives and move the cursors. Call after
 * the events were parsed, so a failed parse leaves them to be resent.
 * Re-checks each cursor, so a concurrent request for the same stream can't
 * archive a line twice. Returns the events actually archived.
 */
export function commitArchive(userId: string, events: RawEvent[]): RawEvent[] {
	const db = getDb();
	const baseDir = rawArchiveDir();
	const receivedAt = new Date().toISOString();
	const committed = new Set<RawEvent>();

	for (const streamEvents of groupByStream(events)) {
		const first = streamEvents[0];
		if (!first) continue;

		db.transaction(() => {
			const stream = findStream(userId, first);
			let cursor = stream?.last_offset ?? -1;
			const fresh = streamEvents.filter((e) => {
				if (e.offset <= cursor) return false;
				cursor = e.offset;
				return true;
			});
			if (fresh.length === 0) return;

			const relPath =
				stream?.archive_path ??
				join(
					rawUserDir(userId),
					first.source.replace(/[^a-z0-9_-]/gi, "_"),
					`${sha(streamKey(first))}.jsonl.zst`,
				);
			const absPath = join(baseDir, relPath);
			mkdirSync(dirname(absPath), { recursive: true });

			// Anything past the committed size is a frame torn by a crash, or one
			// written before the cursor update failed; its lines will be (or were)
			// resent, so cut it off rather than leave unreadable bytes mid-file.
			const committedBytes = stream?.archived_bytes ?? 0;
			if (existsSync(absPath) && statSync(absPath).size > committedBytes) {
				truncateSync(absPath, committedBytes);
			}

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
			const frame = encodeFrame(`${payload}\n`);
			appendFileSync(absPath, frame);

			if (!stream) {
				db.query(
					`INSERT INTO raw_streams (id, user_id, source, host, file, archive_path, last_offset, lines, archived_bytes)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				).run(
					crypto.randomUUID(),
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
			for (const e of fresh) committed.add(e);
		})();
	}

	return events.filter((e) => committed.has(e));
}

/** Read back a stream's archived lines, in order. A torn final frame is ignored. */
export async function readArchive(relPath: string): Promise<ArchivedLine[]> {
	const bytes = new Uint8Array(await Bun.file(join(rawArchiveDir(), relPath)).arrayBuffer());
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const out: ArchivedLine[] = [];
	let pos = 0;
	while (pos + 4 <= bytes.byteLength) {
		const len = view.getUint32(pos, true);
		if (pos + 4 + len > bytes.byteLength) break;
		const text = new TextDecoder().decode(
			Bun.zstdDecompressSync(bytes.subarray(pos + 4, pos + 4 + len)),
		);
		pos += 4 + len;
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
	}
	return out;
}
