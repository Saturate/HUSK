import { describe, expect, test } from "bun:test";
import { RELAY_ENDPOINT, planClaudeSettings, shellQuote } from "./claude-settings.js";

const collector = "/Users/Me Too/.husk/bin/husk-collector";
const quoted = `'${collector}'`;

describe("planClaudeSettings", () => {
	test("empty settings get OTel export to the relay and a recording status line", () => {
		const plan = planClaudeSettings({}, collector);
		expect(plan.settings.env).toMatchObject({
			CLAUDE_CODE_ENABLE_TELEMETRY: "1",
			OTEL_LOGS_EXPORTER: "otlp",
			OTEL_METRICS_EXPORTER: "otlp",
			OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
			OTEL_EXPORTER_OTLP_ENDPOINT: RELAY_ENDPOINT,
			OTEL_LOG_USER_PROMPTS: "1",
			OTEL_LOG_TOOL_DETAILS: "1",
		});
		expect(plan.settings.statusLine).toEqual({ type: "command", command: `${quoted} statusline` });
		expect(plan.otherEndpoint).toBeNull();
		expect(plan.changes.length).toBeGreaterThan(0);
	});

	test("an existing status line keeps running, wrapped", () => {
		const plan = planClaudeSettings(
			{ statusLine: { type: "command", command: "ccbar --compact 'a b'", refreshInterval: 1 } },
			collector,
		);
		expect(plan.settings.statusLine).toEqual({
			type: "command",
			command: `${quoted} statusline -- sh -c 'ccbar --compact '\\''a b'\\'''`,
			refreshInterval: 1,
		});
	});

	test("running it twice changes nothing the second time", () => {
		const once = planClaudeSettings({ statusLine: { type: "command", command: "ccbar" } }, collector);
		const twice = planClaudeSettings(once.settings, collector);
		expect(twice.settings).toEqual(once.settings);
		expect(twice.changes).toEqual([]);
	});

	test("another OTel endpoint is reported, not silently replaced", () => {
		const plan = planClaudeSettings(
			{ env: { OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.example.com" } },
			collector,
		);
		expect(plan.otherEndpoint).toBe("https://otel.example.com");
		expect(plan.settings.env?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("https://otel.example.com");
	});

	test("unrelated settings and env vars are kept", () => {
		const plan = planClaudeSettings({ model: "opus", env: { FOO: "bar" }, cleanupPeriodDays: 30 }, collector);
		expect(plan.settings.model).toBe("opus");
		expect(plan.settings.env?.FOO).toBe("bar");
		expect(plan.settings.cleanupPeriodDays).toBe(30);
		expect(plan.shortRetention).toBe(30);
	});

	test("retention of a year or more is not flagged", () => {
		expect(planClaudeSettings({ cleanupPeriodDays: 365000 }, collector).shortRetention).toBeNull();
		expect(planClaudeSettings({}, collector).shortRetention).toBe(30);
	});
});

describe("shellQuote", () => {
	test("single-quotes and escapes embedded quotes", () => {
		expect(shellQuote("it's")).toBe(`'it'\\''s'`);
	});
});
