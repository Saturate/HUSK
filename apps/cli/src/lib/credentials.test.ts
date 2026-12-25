import {
	afterEach,
	beforeEach,
	describe,
	expect,
	mock,
	test,
} from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Mock clack and ui before importing credentials
mock.module("@clack/prompts", () => ({
	intro: () => {},
	outro: () => {},
	cancel: () => {},
	note: () => {},
	text: () => Promise.resolve(""),
	select: () => Promise.resolve(""),
	spinner: () => ({ start: () => {}, stop: () => {}, message: () => {} }),
	log: { info: () => {}, success: () => {}, warning: () => {} },
	isCancel: () => false,
}));

mock.module("./ui.js", () => ({
	banner: () => {},
	handleCancel: () => {},
	isInteractive: () => true,
	withSpinner: async (_msg: string, fn: () => Promise<unknown>) => fn(),
}));

// Redirect paths to temp dir so tests don't touch real ~/.husk/
const tempDir = mkdtempSync(join(tmpdir(), "husk-cred-test-"));

mock.module("./paths.js", () => ({
	paths: {
		home: tempDir,
		server: join(tempDir, "server"),
		serverApp: join(tempDir, "server", "apps", "server"),
		bin: join(tempDir, "bin"),
		collector: join(tempDir, "bin", "husk-collector"),
		collectorLog: join(tempDir, "collector.log"),
		collectorPlist: join(tempDir, "io.husk.collector.plist"),
		collectorUnit: join(tempDir, "husk-collector.service"),
		data: join(tempDir, "data"),
		config: join(tempDir, "husk.toml"),
		credentials: join(tempDir, "credentials.json"),
		log: join(tempDir, "husk.log"),
		pid: join(tempDir, "husk.pid"),
		version: join(tempDir, "version.json"),
		modelsPath: join(tempDir, "data", "models"),
		dbPath: join(tempDir, "data", "husk.db"),
		vectorsPath: join(tempDir, "data", "husk-vectors.db"),
		launchdPlist: join(tempDir, "io.husk.server.plist"),
		systemdUnit: join(tempDir, "husk.service"),
	},
}));

const { isFirstRun, setupAdmin, readCredentials, saveCredentials } = await import(
	"./credentials.js"
);

// Bun's fetch type also carries preconnect, which a bare mock lacks.
function mockFetch(impl: (input: string | URL | Request) => Promise<Response>) {
	globalThis.fetch = Object.assign(mock(impl), { preconnect: fetch.preconnect });
}

describe("isFirstRun", () => {
	test("returns true on 503", async () => {
		const originalFetch = globalThis.fetch;
		mockFetch(() =>
			Promise.resolve(new Response(null, { status: 503 })),
		);
		try {
			expect(await isFirstRun("http://localhost:3000")).toBe(true);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("returns false on 200", async () => {
		const originalFetch = globalThis.fetch;
		mockFetch(() =>
			Promise.resolve(new Response(null, { status: 200 })),
		);
		try {
			expect(await isFirstRun("http://localhost:3000")).toBe(false);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("returns false on 401", async () => {
		const originalFetch = globalThis.fetch;
		mockFetch(() =>
			Promise.resolve(new Response(null, { status: 401 })),
		);
		try {
			expect(await isFirstRun("http://localhost:3000")).toBe(false);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("returns false on network error", async () => {
		const originalFetch = globalThis.fetch;
		mockFetch(() => Promise.reject(new Error("ECONNREFUSED")));
		try {
			expect(await isFirstRun("http://localhost:3000")).toBe(false);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});

describe("readCredentials", () => {
	test("returns null when file doesn't exist", () => {
		expect(readCredentials()).toBeNull();
	});

	test("returns parsed credentials from disk", () => {
		const creds = { url: "http://localhost:3000", apiKey: "sk-test", username: "admin" };
		writeFileSync(join(tempDir, "credentials.json"), JSON.stringify(creds));
		const result = readCredentials();
		expect(result).toEqual(creds);
	});

	test("returns null for corrupt JSON", () => {
		writeFileSync(join(tempDir, "credentials.json"), "{not valid json!!!");
		expect(readCredentials()).toBeNull();
	});

	test("returns null for JSON that fails schema validation", () => {
		writeFileSync(
			join(tempDir, "credentials.json"),
			JSON.stringify({ url: 123, apiKey: null }),
		);
		expect(readCredentials()).toBeNull();
	});

	afterEach(() => {
		try {
			unlinkSync(join(tempDir, "credentials.json"));
		} catch {}
	});
});

describe("setupAdmin", () => {
	let originalFetch: typeof globalThis.fetch;

	beforeEach(() => {
		originalFetch = globalThis.fetch;
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		try {
			unlinkSync(join(tempDir, "credentials.json"));
		} catch {}
	});

	test("chains /setup → /auth/login → /api/keys correctly", async () => {
		const calls: string[] = [];

		mockFetch((url: string | URL | Request) => {
			const urlStr = url.toString();
			calls.push(urlStr);

			if (urlStr.endsWith("/setup")) {
				return Promise.resolve(
					new Response(JSON.stringify({ ok: true }), { status: 200 }),
				);
			}
			if (urlStr.endsWith("/api/auth/login")) {
				return Promise.resolve(
					new Response(JSON.stringify({ ok: true }), {
						status: 200,
						headers: {
							"set-cookie":
								"husk_session=test-session-token; Path=/; HttpOnly",
						},
					}),
				);
			}
			if (urlStr.endsWith("/api/keys")) {
				return Promise.resolve(
					new Response(JSON.stringify({ key: "husk_test_key_123" }), {
						status: 200,
					}),
				);
			}
			return Promise.resolve(new Response(null, { status: 404 }));
		});

		const creds = await setupAdmin(
			"http://localhost:3000",
			"admin",
			"pass123",
		);

		expect(calls).toEqual([
			"http://localhost:3000/setup",
			"http://localhost:3000/api/auth/login",
			"http://localhost:3000/api/keys",
		]);
		expect(creds.url).toBe("http://localhost:3000");
		expect(creds.apiKey).toBe("husk_test_key_123");
		expect(creds.username).toBe("admin");
	});

	test("saves credentials to disk", async () => {
		mockFetch((url: string | URL | Request) => {
			const urlStr = url.toString();
			if (urlStr.endsWith("/setup")) {
				return Promise.resolve(
					new Response(JSON.stringify({ ok: true }), { status: 200 }),
				);
			}
			if (urlStr.endsWith("/api/auth/login")) {
				return Promise.resolve(
					new Response(JSON.stringify({ ok: true }), {
						status: 200,
						headers: {
							"set-cookie": "husk_session=tok; Path=/; HttpOnly",
						},
					}),
				);
			}
			if (urlStr.endsWith("/api/keys")) {
				return Promise.resolve(
					new Response(JSON.stringify({ key: "husk_saved_key" }), {
						status: 200,
					}),
				);
			}
			return Promise.resolve(new Response(null, { status: 404 }));
		});

		await setupAdmin("http://localhost:3000", "admin", "pass");

		const saved = JSON.parse(
			readFileSync(join(tempDir, "credentials.json"), "utf-8"),
		);
		expect(saved.apiKey).toBe("husk_saved_key");
		expect(saved.url).toBe("http://localhost:3000");
		expect(saved.username).toBe("admin");
	});

	test("throws on failed /setup", async () => {
		mockFetch(() =>
			Promise.resolve(
				new Response(JSON.stringify({ error: "Already configured" }), {
					status: 409,
				}),
			),
		);

		expect(
			setupAdmin("http://localhost:3000", "admin", "pass"),
		).rejects.toThrow("Already configured");
	});

	test("throws when login fails", async () => {
		mockFetch((url: string | URL | Request) => {
			const urlStr = url.toString();
			if (urlStr.endsWith("/setup")) {
				return Promise.resolve(
					new Response(JSON.stringify({ ok: true }), { status: 200 }),
				);
			}
			// Login returns 401
			return Promise.resolve(new Response(null, { status: 401 }));
		});

		expect(
			setupAdmin("http://localhost:3000", "admin", "pass"),
		).rejects.toThrow("Login failed");
	});

	test("throws when no session cookie in login response", async () => {
		mockFetch((url: string | URL | Request) => {
			const urlStr = url.toString();
			if (urlStr.endsWith("/setup")) {
				return Promise.resolve(
					new Response(JSON.stringify({ ok: true }), { status: 200 }),
				);
			}
			if (urlStr.endsWith("/api/auth/login")) {
				// 200 but no set-cookie header
				return Promise.resolve(
					new Response(JSON.stringify({ ok: true }), { status: 200 }),
				);
			}
			return Promise.resolve(new Response(null, { status: 404 }));
		});

		expect(
			setupAdmin("http://localhost:3000", "admin", "pass"),
		).rejects.toThrow("No session cookie");
	});

	test("throws when /setup returns non-JSON body", async () => {
		mockFetch(() =>
			Promise.resolve(new Response("Internal Server Error", { status: 500 })),
		);

		expect(
			setupAdmin("http://localhost:3000", "admin", "pass"),
		).rejects.toThrow();
	});
});

describe("saveCredentials", () => {
	test("keeps the keys of other collector targets and drops the old default key", () => {
		const file = join(tempDir, "credentials.json");
		writeFileSync(
			file,
			JSON.stringify({
				url: "http://old",
				apiKey: "husk_old",
				targets: { default: { apiKey: "husk_old" }, team: { apiKey: "husk_team" } },
			}),
		);
		saveCredentials({ url: "http://new", apiKey: "husk_new" });
		expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual({
			url: "http://new",
			apiKey: "husk_new",
			targets: { team: { apiKey: "husk_team" } },
		});
		unlinkSync(file);
	});
});
