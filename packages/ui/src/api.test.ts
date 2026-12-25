import { afterEach, describe, expect, test } from "bun:test";
import { ApiError, SetupRequiredError, api, configureApi } from "./api";

function answer(body: string) {
	configureApi({ fetch: async () => new Response(body, { status: 503 }) });
}

afterEach(() => configureApi({ fetch: (path, init) => fetch(path, init) }));

describe("503 responses", () => {
	test("mean setup only when the server says so", async () => {
		answer(JSON.stringify({ error: "Server not configured.", code: "setup_required" }));
		await expect(api.getRateLimits()).rejects.toBeInstanceOf(SetupRequiredError);
	});

	test("are ordinary errors when the database is briefly locked", async () => {
		answer(JSON.stringify({ error: "Temporarily unavailable" }));
		const error = await api.getRateLimits().catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ApiError);
		expect(error).not.toBeInstanceOf(SetupRequiredError);
	});

	test("from a proxy without a JSON body are ordinary errors too", async () => {
		answer("<html>bad gateway</html>");
		const error = await api.getRateLimits().catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ApiError);
		expect(error).not.toBeInstanceOf(SetupRequiredError);
	});
});
