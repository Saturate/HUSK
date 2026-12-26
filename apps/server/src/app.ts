import { join, relative, resolve } from "node:path";
import { MAX_BLOB_BYTES } from "@husk/contracts";
import { honoLogger } from "@logtape/hono";
import { getLogger } from "@logtape/logtape";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { serveStatic } from "hono/bun";
import { HTTPException } from "hono/http-exception";
import { NONCE, secureHeaders } from "hono/secure-headers";
import { admin } from "./admin.js";
import { auth, invites, keys, users } from "./auth.js";
import { isTransientDbError } from "./db-errors.js";
import { getDb } from "./db.js";
import { graphApi } from "./graph-api.js";
import { getGraphProviderOrNull } from "./graph.js";
import { ingest } from "./ingest.js";
import { mountMcp } from "./mcp.js";
import { isGitHubOAuthEnabled, oauth } from "./oauth.js";
import { MAX_OTLP_BODY_BYTES, otlpReceiver } from "./otlp-receiver.js";
import { rateLimiter } from "./rate-limit.js";
import { sessions } from "./sessions.js";
import { setup, setupGuard } from "./setup.js";
import { getStorageProvider } from "./storage.js";
import { telemetryApi } from "./telemetry-api.js";
import { getTelemetryProviderOrNull } from "./telemetry.js";

const log = getLogger(["husk", "server"]);

const app = new Hono();

app.use("*", honoLogger({ category: ["husk", "http"] }));
app.use(
	"*",
	secureHeaders({
		contentSecurityPolicy: {
			defaultSrc: ["'self'"],
			scriptSrc: ["'self'", NONCE],
			styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
			fontSrc: ["'self'", "https://fonts.gstatic.com"],
			imgSrc: ["'self'", "data:", "https://avatars.githubusercontent.com"],
			connectSrc: ["'self'"],
			frameAncestors: ["'none'"],
			baseUri: ["'self'"],
			formAction: ["'self'"],
		},
	}),
);
// Transcript batches and OTLP exports are larger than other API bodies; the
// handlers enforce the same caps.
const defaultBodyLimit = bodyLimit({ maxSize: 1024 * 1024 });
const eventsBodyLimit = bodyLimit({ maxSize: 16 * 1024 * 1024 });
const blobBodyLimit = bodyLimit({ maxSize: MAX_BLOB_BYTES });
const otlpBodyLimit = bodyLimit({ maxSize: MAX_OTLP_BODY_BYTES });
app.use("*", (c, next) => {
	if (c.req.path.startsWith("/telemetry/ingest/events")) return eventsBodyLimit(c, next);
	if (c.req.path.startsWith("/telemetry/ingest/blobs/") && c.req.method === "PUT")
		return blobBodyLimit(c, next);
	if (c.req.path.startsWith("/v1/")) return otlpBodyLimit(c, next);
	return defaultBodyLimit(c, next);
});
app.use("*", setupGuard());

app.get("/health", async (c) => {
	const checks: Record<string, string> = { server: "ok" };

	try {
		getDb().query("SELECT 1").get();
		checks.database = "ok";
	} catch {
		checks.database = "error";
	}

	try {
		const storage = getStorageProvider();
		checks.vector_storage = (await storage.healthy()) ? "ok" : "error";
	} catch {
		checks.vector_storage = "not configured";
	}

	const graphProvider = getGraphProviderOrNull();
	if (graphProvider) {
		try {
			checks.graph = (await graphProvider.healthy()) ? "ok" : "error";
		} catch {
			checks.graph = "error";
		}
	}

	const telemetryProvider = getTelemetryProviderOrNull();
	if (telemetryProvider) {
		try {
			checks.telemetry = (await telemetryProvider.healthy()) ? "ok" : "error";
		} catch {
			checks.telemetry = "error";
		}
	}

	const overall = checks.database === "ok" ? "ok" : "degraded";
	return c.json({ status: overall, checks });
});

app.use("/setup/*", rateLimiter({ window: 60, max: 5 }));
const credentialLimiter = rateLimiter({ window: 60, max: 10 });
const sessionCheckLimiter = rateLimiter({ window: 60, max: 120 });
const SESSION_CHECKS = new Set(["/api/auth/me", "/api/auth/providers"]);
app.use("/api/auth/*", (c, next) =>
	SESSION_CHECKS.has(c.req.path) ? sessionCheckLimiter(c, next) : credentialLimiter(c, next),
);
app.use("/api/users/*", rateLimiter({ window: 60, max: 20 }));
app.use("/api/invites/*", rateLimiter({ window: 60, max: 10 }));
app.use("/ingest/*", rateLimiter({ window: 60, max: 200 }));
app.use("/mcp/*", rateLimiter({ window: 60, max: 60 }));
app.use("/hooks/*", rateLimiter({ window: 60, max: 120 }));

app.route("/setup", setup);
app.route("/api/auth", auth);
app.route("/api/auth", oauth);
app.route("/api/keys", keys);
app.route("/api/users", users);
app.route("/api/invites", invites);
app.route("/api/admin", admin);

// Providers endpoint - returns which auth methods are available
app.get("/api/auth/providers", (c) => {
	return c.json({
		github: isGitHubOAuthEnabled(),
	});
});

app.route("/api/graph", graphApi);

app.route("/ingest", ingest);
app.route("/hooks", sessions);
const telemetryIngestLimiter = rateLimiter({ window: 60, max: 6000 });
const telemetryQueryLimiter = rateLimiter({ window: 60, max: 120 });
app.use("/telemetry/*", (c, next) =>
	c.req.path.startsWith("/telemetry/ingest/")
		? telemetryIngestLimiter(c, next)
		: telemetryQueryLimiter(c, next),
);
app.route("/telemetry", telemetryApi);
app.use("/v1/*", rateLimiter({ window: 60, max: 200 }));
app.route("/", otlpReceiver);
mountMcp(app);

// Serve built UI static assets
// The web app is built into apps/web/dist; Docker images and installs can
// point elsewhere with HUSK_UI_DIR.
const uiDir = process.env.HUSK_UI_DIR ?? resolve(import.meta.dir, "../../web/dist");
const uiRoot = relative(process.cwd(), uiDir) || ".";
app.use("/assets/*", serveStatic({ root: uiRoot }));
app.use("/favicon.svg", serveStatic({ root: uiRoot, path: "favicon.svg" }));

// SPA fallback - serve index.html with nonce injected into script tags
app.get("*", async (c) => {
	try {
		const html = await Bun.file(join(uiDir, "index.html")).text();
		const nonce = c.get("secureHeadersNonce");
		const nonced = html.replace(/<script /g, `<script nonce="${nonce}" `);
		return c.html(nonced);
	} catch {
		return c.notFound();
	}
});

app.onError((err, c) => {
	if (err instanceof HTTPException) return err.getResponse();
	// Lock contention or a dropped database connection: tell clients to retry
	// (OTLP exporters and the relay only retry 429/502/503/504).
	if (isTransientDbError(err)) {
		log.warn("Transient error, asking client to retry: {error}", { error: err });
		c.header("Retry-After", "5");
		return c.json({ error: "Temporarily unavailable, retry later." }, 503);
	}
	if (err instanceof SyntaxError && err.message.includes("JSON")) {
		return c.json({ error: "Invalid JSON in request body." }, 400);
	}
	log.error(err);
	return c.json({ error: "Internal server error." }, 500);
});

export { app };
