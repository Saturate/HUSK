import type { Context, Next } from "hono";
import { getUserById } from "./db.js";
import type { AppEnv } from "./env.js";

const running = new Map<string, Set<Promise<unknown>>>();
const deleting = new Set<string>();

export async function ingestForUser<T>(
	userId: string,
	work: () => Promise<T> | T,
): Promise<{ ok: true; value: T } | { ok: false }> {
	if (deleting.has(userId) || !getUserById(userId)) return { ok: false };
	const mine = running.get(userId) ?? new Set();
	running.set(userId, mine);
	const job = (async () => work())();
	mine.add(job);
	try {
		return { ok: true, value: await job };
	} finally {
		mine.delete(job);
		if (mine.size === 0) running.delete(userId);
	}
}

export async function ingestWhileUserExists(c: Context<AppEnv>, next: Next) {
	const userId = c.get("apiKey")?.user_id;
	if (!userId) return next();
	await c.req.arrayBuffer();
	const ingest = await ingestForUser(userId, next);
	if (!ingest.ok) return c.json({ error: "User no longer exists." }, 401);
}

export async function withIngestsStopped(userId: string, work: () => Promise<void>): Promise<void> {
	deleting.add(userId);
	try {
		await Promise.allSettled([...(running.get(userId) ?? [])]);
		await work();
	} finally {
		deleting.delete(userId);
	}
}
