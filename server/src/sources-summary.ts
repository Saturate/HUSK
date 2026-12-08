import { getDb } from "./db.js";

export interface SourceSummary {
	/** Only when listing every user's sources. */
	username?: string;
	host: string;
	source: string;
	/** Streamed line by line, or uploaded as whole files. */
	kind: "lines" | "files";
	/** Sessions/streams for line sources, distinct paths for file sources. */
	items: number;
	lines: number | null;
	bytes: number;
	last_seen: string;
}

interface Row {
	username: string;
	host: string;
	source: string;
	items: number;
	lines: number | null;
	bytes: number | null;
	last_seen: string;
}

/** SQLite's datetime('now') is UTC without a zone marker. */
function toIso(sqliteTime: string): string {
	return `${sqliteTime.replace(" ", "T")}Z`;
}

/**
 * What each collector host has sent, per source: line sources from the raw
 * archive's streams, whole-file sources from the blob store.
 */
export function listSources(userId: string | null): SourceSummary[] {
	const db = getDb();
	const scope = userId === null ? "" : "WHERE x.user_id = ?";
	const params = userId === null ? [] : [userId];

	const lineRows = db
		.query<Row, string[]>(
			`SELECT u.username, x.host, x.source, COUNT(*) AS items, SUM(x.lines) AS lines,
				SUM(x.archived_bytes) AS bytes, MAX(x.updated_at) AS last_seen
			 FROM raw_streams x JOIN users u ON u.id = x.user_id
			 ${scope}
			 GROUP BY x.user_id, x.host, x.source`,
		)
		.all(...params);

	const fileRows = db
		.query<Row, string[]>(
			`SELECT u.username, x.host, x.source, COUNT(DISTINCT x.path) AS items, NULL AS lines,
				(SELECT COALESCE(SUM(b.size), 0) FROM raw_blobs b WHERE b.user_id = x.user_id AND b.sha256 IN (
					SELECT r.sha256 FROM raw_blob_refs r
					WHERE r.user_id = x.user_id AND r.host = x.host AND r.source = x.source)) AS bytes,
				MAX(x.first_seen_at) AS last_seen
			 FROM raw_blob_refs x JOIN users u ON u.id = x.user_id
			 ${scope}
			 GROUP BY x.user_id, x.host, x.source`,
		)
		.all(...params);

	const toSummary = (kind: SourceSummary["kind"]) => (r: Row) => ({
		...(userId === null ? { username: r.username } : {}),
		host: r.host,
		source: r.source,
		kind,
		items: r.items,
		lines: kind === "lines" ? (r.lines ?? 0) : null,
		bytes: r.bytes ?? 0,
		last_seen: toIso(r.last_seen),
	});

	return [...lineRows.map(toSummary("lines")), ...fileRows.map(toSummary("files"))].sort(
		(a, b) =>
			(a.username ?? "").localeCompare(b.username ?? "") ||
			a.host.localeCompare(b.host) ||
			a.source.localeCompare(b.source),
	);
}
