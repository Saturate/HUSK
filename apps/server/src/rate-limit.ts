import type { Context, Next } from "hono";
import { getConnInfo } from "hono/bun";

interface RateLimitOpts {
	/** Window size in seconds */
	window: number;
	/** Max requests per window */
	max: number;
}

const allStores: Map<string, number[]>[] = [];

/** Clear all rate limit state - used between tests */
export function resetRateLimiters() {
	for (const store of allStores) store.clear();
}

/**
 * In-memory sliding window rate limiter keyed by client address.
 * Entries are lazily pruned on each request - no timers needed.
 */
export function rateLimiter(opts: RateLimitOpts) {
	const hits = new Map<string, number[]>();
	allStores.push(hits);

	return async (c: Context, next: Next) => {
		const key = clientAddress(peerAddress(c), c.req.header("x-forwarded-for"));
		const now = Date.now();
		const windowMs = opts.window * 1000;

		const timestamps = (hits.get(key) ?? []).filter((t) => now - t < windowMs);

		if (timestamps.length >= opts.max) {
			c.header("Retry-After", String(opts.window));
			return c.json({ error: "Too many requests." }, 429);
		}

		timestamps.push(now);
		hits.set(key, timestamps);

		// Lazy cleanup: drop stale keys every ~100 requests
		if (hits.size > 1000) {
			for (const [k, ts] of hits) {
				const fresh = ts.filter((t) => now - t < windowMs);
				if (fresh.length === 0) hits.delete(k);
				else hits.set(k, fresh);
			}
		}

		return next();
	};
}

function peerAddress(c: Context): string | undefined {
	try {
		return getConnInfo(c).remote.address;
	} catch {
		// No Bun server behind this request (tests call app.request directly).
		return undefined;
	}
}

const PRIVATE_V4 = [/^127\./, /^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./];

function isPrivateAddress(ip: string): boolean {
	const v4 = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
	if (PRIVATE_V4.some((r) => r.test(v4))) return true;
	const lower = ip.toLowerCase();
	return lower === "::1" || lower.startsWith("fc") || lower.startsWith("fd");
}

/**
 * The address to rate-limit by. X-Forwarded-For is only believed when the
 * connection comes from loopback or a private network, where a reverse proxy
 * sits; then its last entry, the one that proxy appended, is the client.
 * Anyone else could put any address in the header.
 */
export function clientAddress(peer: string | undefined, forwardedFor: string | undefined): string {
	if (!peer) return "unknown";
	if (forwardedFor && isPrivateAddress(peer)) {
		const last = forwardedFor.split(",").pop()?.trim();
		if (last) return last;
	}
	return peer;
}
