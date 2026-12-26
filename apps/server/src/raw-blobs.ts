import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getDb } from "./db.js";
import { rawArchiveDir, rawUserDir } from "./raw-archive.js";

/**
 * Whole files the collectors upload (tool outputs, file-history snapshots,
 * session metadata), stored once per user by sha256 and zstd-compressed.
 * raw_blob_refs records every (source, host, path) that held each blob, so a
 * file rewritten in place keeps its history.
 *
 * Blobs are per user: a shared store would let any key holder learn whether
 * someone else has a given file by asking which hashes are missing.
 */

export interface BlobRef {
	source: string;
	host: string;
	path: string;
	sha256: string;
}

function blobRelPath(userId: string, sha256: string): string {
	return join("blobs", rawUserDir(userId), sha256.slice(0, 2), `${sha256}.zst`);
}

export function hasBlob(userId: string, sha256: string): boolean {
	const row = getDb()
		.query<{ stored_path: string }, [string, string]>(
			"SELECT stored_path FROM raw_blobs WHERE user_id = ? AND sha256 = ?",
		)
		.get(userId, sha256);
	return row !== null && existsSync(join(rawArchiveDir(), row.stored_path));
}

export function recordRef(userId: string, ref: BlobRef): void {
	getDb()
		.query(
			`INSERT OR IGNORE INTO raw_blob_refs (user_id, source, host, path, sha256)
			 VALUES (?, ?, ?, ?, ?)`,
		)
		.run(userId, ref.source, ref.host, ref.path, ref.sha256);
}

/** Returns false when the blob was already stored. */
export function storeBlob(userId: string, ref: BlobRef, bytes: Uint8Array): boolean {
	const relPath = blobRelPath(userId, ref.sha256);
	const absPath = join(rawArchiveDir(), relPath);
	const isNew = !hasBlob(userId, ref.sha256);
	if (isNew || !existsSync(absPath)) {
		mkdirSync(dirname(absPath), { recursive: true });
		// Write then rename, so a crash never leaves a truncated blob under its hash.
		const tmp = `${absPath}.${crypto.randomUUID()}.tmp`;
		writeFileSync(tmp, Bun.zstdCompressSync(bytes));
		renameSync(tmp, absPath);
	}
	getDb()
		.query(
			`INSERT OR IGNORE INTO raw_blobs (user_id, sha256, size, stored_path)
			 VALUES (?, ?, ?, ?)`,
		)
		.run(userId, ref.sha256, bytes.byteLength, relPath);
	recordRef(userId, ref);
	return isNew;
}

export async function deleteRawFiles(userId: string): Promise<void> {
	const dir = rawUserDir(userId);
	for (const path of [join(rawArchiveDir(), dir), join(rawArchiveDir(), "blobs", dir)]) {
		await rm(path, { recursive: true, force: true });
	}
}

export async function readBlob(userId: string, sha256: string): Promise<Uint8Array | null> {
	const row = getDb()
		.query<{ stored_path: string }, [string, string]>(
			"SELECT stored_path FROM raw_blobs WHERE user_id = ? AND sha256 = ?",
		)
		.get(userId, sha256);
	if (!row) return null;
	const compressed = new Uint8Array(
		await Bun.file(join(rawArchiveDir(), row.stored_path)).arrayBuffer(),
	);
	return new Uint8Array(Bun.zstdDecompressSync(compressed));
}
