import { beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { createUser, deleteUser } from "./db.js";
import type { AppEnv } from "./env.js";
import { createTestApp } from "./test-helpers.js";
import { ingestForUser, ingestWhileUserExists, withIngestsStopped } from "./user-ingests.js";

describe("ingests while a user is being deleted", () => {
	let userId: string;

	beforeEach(() => {
		createTestApp();
		userId = createUser("leaver", "x");
	});

	test("deletion waits for a running ingest and refuses new ones", async () => {
		const order: string[] = [];
		const gate = Promise.withResolvers<void>();
		const running = ingestForUser(userId, async () => {
			await gate.promise;
			order.push("ingest");
		});
		const deletion = withIngestsStopped(userId, async () => {
			order.push("delete");
			deleteUser(userId);
		});
		expect(await ingestForUser(userId, () => 1)).toEqual({ ok: false });
		gate.resolve();
		await Promise.all([running, deletion]);
		expect(order).toEqual(["ingest", "delete"]);
		expect(await ingestForUser(userId, () => 1)).toEqual({ ok: false });
	});

	test("a route behind the middleware finishes before the deletion, then refuses", async () => {
		const order: string[] = [];
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const api = new Hono<AppEnv>();
		api.use("*", (c, next) => {
			c.set("apiKey", {
				id: "k",
				user_id: userId,
				label: "test",
				key_prefix: "husk_",
				scopes: "ingest",
				is_active: 1,
				expires_at: null,
				created_at: "",
				last_used_at: null,
			});
			return next();
		});
		api.use("*", ingestWhileUserExists);
		api.post("/", async (c) => {
			const body = await c.req.json();
			entered.resolve();
			await gate.promise;
			order.push("ingest");
			return c.json(body);
		});
		const post = () => api.request("/", { method: "POST", body: JSON.stringify({ n: 1 }) });

		const running = post();
		await entered.promise;
		const deletion = withIngestsStopped(userId, async () => {
			order.push("delete");
			deleteUser(userId);
		});
		gate.resolve();
		const response = await running;
		await deletion;
		expect(await response.json()).toEqual({ n: 1 });
		expect(order).toEqual(["ingest", "delete"]);
		expect((await post()).status).toBe(401);
	});

	test("a failed deletion lets the user's ingests through again", async () => {
		const failing = withIngestsStopped(userId, async () => {
			throw new Error("disk full");
		});
		await expect(failing).rejects.toThrow("disk full");
		expect(await ingestForUser(userId, () => 1)).toEqual({ ok: true, value: 1 });
	});
});
