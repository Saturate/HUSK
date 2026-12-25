import { describe, expect, test } from "bun:test";
import { clientAddress } from "./rate-limit.js";
import { createTestApp, getToken, setupAdmin } from "./test-helpers.js";

describe("rate limiting", () => {
	test("blocks after exceeding max requests on /api/auth", async () => {
		const app = createTestApp();
		await setupAdmin(app);

		// /api/auth rate limit: 10 req / 60s window
		const responses = [];
		for (let i = 0; i < 12; i++) {
			const res = await app.request("/api/auth/login", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ username: "admin", password: "wrong" }),
			});
			responses.push(res.status);
		}

		// First 10 should be 401 (wrong password), then 429
		const rateLimited = responses.filter((s) => s === 429);
		expect(rateLimited.length).toBeGreaterThanOrEqual(1);
	});

	test("reloading the app does not use up login attempts or log the user out", async () => {
		const app = createTestApp();
		await setupAdmin(app);
		const token = await getToken(app);

		for (let i = 0; i < 30; i++) {
			const me = await app.request("/api/auth/me", {
				headers: { Cookie: `husk_session=${token}` },
			});
			expect(me.status).toBe(200);
			expect((await app.request("/api/auth/providers")).status).toBe(200);
		}

		const login = await app.request("/api/auth/login", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ username: "admin", password: "password123" }),
		});
		expect(login.status).toBe(200);
	});

	test("returns Retry-After header on 429", async () => {
		const app = createTestApp();
		await setupAdmin(app);

		// Exhaust the rate limit on /api/auth
		for (let i = 0; i < 11; i++) {
			await app.request("/api/auth/login", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ username: "admin", password: "wrong" }),
			});
		}

		const res = await app.request("/api/auth/login", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ username: "admin", password: "wrong" }),
		});
		expect(res.status).toBe(429);
		expect(res.headers.get("Retry-After")).toBe("60");
	});

	test("rate limit resets between tests via createTestApp", async () => {
		// createTestApp calls resetRateLimiters, so this test should start fresh
		const app = createTestApp();
		await setupAdmin(app);

		// First login attempt should succeed, not be rate limited
		const res = await app.request("/api/auth/login", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ username: "admin", password: "password123" }),
		});
		expect(res.status).toBe(200);
	});

	test("different rate limit buckets are independent", async () => {
		const app = createTestApp();
		await setupAdmin(app);

		// Exhaust /api/auth limit (10 requests)
		for (let i = 0; i < 11; i++) {
			await app.request("/api/auth/login", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ username: "admin", password: "wrong" }),
			});
		}

		// Verify /api/auth is blocked
		const blockedRes = await app.request("/api/auth/login", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ username: "admin", password: "wrong" }),
		});
		expect(blockedRes.status).toBe(429);

		// /health should still work (no rate limit)
		const healthRes = await app.request("/health");
		expect(healthRes.status).toBe(200);
	});

	test("a collector backfill neither hits the query limit nor locks out the dashboard", async () => {
		const app = createTestApp();
		await setupAdmin(app);
		const token = await getToken(app);

		const ingest: number[] = [];
		for (let i = 0; i < 1000; i++) {
			const res = await app.request("/telemetry/ingest/events", {
				method: "POST",
				headers: { Authorization: "Bearer husk_invalid", "Content-Type": "application/json" },
				body: "{}",
			});
			ingest.push(res.status);
		}
		expect(ingest.filter((s) => s === 429)).toHaveLength(0);

		const query = await app.request("/telemetry/agents", {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(query.status).not.toBe(429);
	});
});

describe("client address for rate limiting", () => {
	test("a direct client is keyed by its own address, whatever it claims", () => {
		expect(clientAddress("203.0.113.7", "10.0.0.1")).toBe("203.0.113.7");
	});

	test("behind a local or private proxy, the address the proxy appended counts", () => {
		expect(clientAddress("127.0.0.1", "1.2.3.4, 198.51.100.9")).toBe("198.51.100.9");
		expect(clientAddress("::ffff:172.18.0.3", "198.51.100.9")).toBe("198.51.100.9");
		expect(clientAddress("10.0.0.5", "198.51.100.9")).toBe("198.51.100.9");
		expect(clientAddress("::1", undefined)).toBe("::1");
	});

	test("unknown peer falls back to one shared key", () => {
		expect(clientAddress(undefined, "198.51.100.9")).toBe("unknown");
	});
});
