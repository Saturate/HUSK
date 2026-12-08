import { z } from "zod";

/** Requests husk-collector sends. The Rust side mirrors these by hand. */

export const MAX_EVENTS_BODY_BYTES = 16 * 1024 * 1024;
export const MAX_EVENTS_PER_BATCH = 5000;
/** Bigger outputs arrive as blob uploads instead. */
export const MAX_LINE_BYTES = 8 * 1024 * 1024;
export const MAX_BLOB_BYTES = 32 * 1024 * 1024;
export const MAX_BLOB_CHECK_ITEMS = 1000;

export const sourceNameSchema = z
	.string()
	.min(1)
	.max(64)
	.regex(/^[a-z0-9][a-z0-9._-]*$/);
export const hostSchema = z.string().min(1).max(256);
export const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const pathSchema = z.string().min(1).max(1024);

export const ingestEventSchema = z.object({
	source: sourceNameSchema,
	file: pathSchema,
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
export type IngestEvent = z.infer<typeof ingestEventSchema>;

/** POST /telemetry/ingest/events */
export const ingestEventsBatchSchema = z.object({
	collector_version: z.string().max(64).optional(),
	host: hostSchema,
	events: z.array(ingestEventSchema).max(MAX_EVENTS_PER_BATCH),
});
export type IngestEventsBatch = z.infer<typeof ingestEventsBatchSchema>;

/** POST /telemetry/ingest/blobs/check */
export const blobCheckSchema = z.object({
	host: hostSchema,
	items: z
		.array(
			z.object({
				source: sourceNameSchema,
				path: pathSchema,
				sha256: sha256Schema,
				size: z.number().int().nonnegative().max(MAX_BLOB_BYTES),
			}),
		)
		.max(MAX_BLOB_CHECK_ITEMS),
});
export type BlobCheck = z.infer<typeof blobCheckSchema>;

/** Query string of PUT /telemetry/ingest/blobs/:sha256 */
export const blobUploadQuerySchema = z.object({
	source: sourceNameSchema,
	host: hostSchema,
	path: pathSchema,
});
