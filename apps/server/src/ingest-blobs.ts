import {
	MAX_BLOB_BYTES,
	blobCheckSchema,
	blobUploadQuerySchema,
	sha256Schema,
} from "@husk/contracts";
import type { Context } from "hono";
import type { AppEnv } from "./env.js";
import { hasBlob, recordRef, storeBlob } from "./raw-blobs.js";
import { ingestForUser } from "./user-ingests.js";

/**
 * The collector lists the files it has and gets back the hashes the server
 * lacks. Files already stored are recorded under their path right away, so
 * only the missing ones need an upload.
 */
export async function handleBlobCheck(c: Context<AppEnv>) {
	const apiKey = c.get("apiKey");
	let body: unknown;
	try {
		body = await c.req.json();
	} catch {
		return c.json({ error: "Invalid JSON in request body." }, 400);
	}
	const parsed = blobCheckSchema.safeParse(body);
	if (!parsed.success) return c.json({ error: parsed.error.message }, 400);

	const missing = new Set<string>();
	for (const item of parsed.data.items) {
		if (hasBlob(apiKey.user_id, item.sha256)) {
			recordRef(apiKey.user_id, { ...item, host: parsed.data.host });
		} else {
			missing.add(item.sha256);
		}
	}
	return c.json({ missing: [...missing] });
}

export async function handleBlobUpload(c: Context<AppEnv>) {
	const apiKey = c.get("apiKey");
	const sha = sha256Schema.safeParse(c.req.param("sha256"));
	if (!sha.success) return c.json({ error: "Invalid sha256" }, 400);
	const query = blobUploadQuerySchema.safeParse(c.req.query());
	if (!query.success) return c.json({ error: query.error.message }, 400);

	const bytes = new Uint8Array(await c.req.arrayBuffer());
	if (bytes.byteLength > MAX_BLOB_BYTES) return c.json({ error: "Payload too large" }, 413);
	const actual = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
	if (actual !== sha.data) return c.json({ error: "Body does not match sha256" }, 400);

	const ingest = await ingestForUser(apiKey.user_id, () =>
		storeBlob(apiKey.user_id, { ...query.data, sha256: sha.data }, bytes),
	);
	if (!ingest.ok) return c.json({ error: "User no longer exists." }, 401);
	const created = ingest.value;
	return c.json({ sha256: sha.data, stored: created }, created ? 201 : 200);
}
