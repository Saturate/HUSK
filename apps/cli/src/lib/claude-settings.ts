import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

export const RELAY_ENDPOINT = "http://127.0.0.1:4318";
/** Claude Code's default: transcripts older than this are deleted. */
const DEFAULT_CLEANUP_DAYS = 30;
const MIN_RETENTION_DAYS = 365;
export const LONG_RETENTION_DAYS = 3650;

const OTEL_ENV: Record<string, string> = {
	CLAUDE_CODE_ENABLE_TELEMETRY: "1",
	OTEL_LOGS_EXPORTER: "otlp",
	OTEL_METRICS_EXPORTER: "otlp",
	OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
	OTEL_EXPORTER_OTLP_ENDPOINT: RELAY_ENDPOINT,
	OTEL_LOG_USER_PROMPTS: "1",
	OTEL_LOG_TOOL_DETAILS: "1",
};

const statusLineSchema = z.looseObject({ type: z.string(), command: z.string() });

export const claudeSettingsSchema = z.looseObject({
	env: z.record(z.string(), z.string()).optional(),
	statusLine: statusLineSchema.optional(),
	cleanupPeriodDays: z.number().optional(),
});
export type ClaudeSettings = z.infer<typeof claudeSettingsSchema>;

export interface SettingsPlan {
	settings: ClaudeSettings;
	/** Human-readable list of what would change; empty when nothing would. */
	changes: string[];
	/** An OTel endpoint already set to somewhere other than the relay. */
	otherEndpoint: string | null;
	/** cleanupPeriodDays when it would delete transcripts within a year. */
	shortRetention: number | null;
}

export function shellQuote(s: string): string {
	return `'${s.replaceAll("'", `'\\''`)}'`;
}

export function claudeSettingsPath(): string {
	return join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "settings.json");
}

/**
 * Point Claude Code's OTel export at the collector's relay and route its
 * status line through `husk-collector statusline`, keeping everything else.
 * Never replaces an OTel endpoint the user set elsewhere: that is reported in
 * `otherEndpoint` for the caller to ask about.
 */
export function planClaudeSettings(current: ClaudeSettings, collectorPath: string): SettingsPlan {
	const changes: string[] = [];
	const env = { ...(current.env ?? {}) };
	const existingEndpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;
	const otherEndpoint =
		existingEndpoint !== undefined && existingEndpoint !== RELAY_ENDPOINT ? existingEndpoint : null;

	for (const [key, value] of Object.entries(OTEL_ENV)) {
		if (key === "OTEL_EXPORTER_OTLP_ENDPOINT" && otherEndpoint !== null) continue;
		if (env[key] !== value) {
			env[key] = value;
			changes.push(`env.${key}=${value}`);
		}
	}

	const ours = `${shellQuote(collectorPath)} statusline`;
	let statusLine = current.statusLine;
	if (!statusLine) {
		statusLine = { type: "command", command: ours };
		changes.push("statusLine: record rate limits via husk-collector");
	} else if (!statusLine.command.startsWith(ours)) {
		statusLine = {
			...statusLine,
			command: `${ours} -- sh -c ${shellQuote(statusLine.command)}`,
		};
		changes.push(`statusLine: keep "${current.statusLine?.command}", recorded via husk-collector`);
	}

	const days = current.cleanupPeriodDays ?? DEFAULT_CLEANUP_DAYS;
	return {
		settings: { ...current, env, statusLine },
		changes,
		otherEndpoint,
		shortRetention: days < MIN_RETENTION_DAYS ? days : null,
	};
}

export function readClaudeSettings(path: string): ClaudeSettings {
	if (!existsSync(path)) return {};
	return claudeSettingsSchema.parse(JSON.parse(readFileSync(path, "utf-8")));
}

/** Writes the settings after copying the current file to a timestamped backup. Returns the backup path. */
export function writeClaudeSettings(path: string, settings: ClaudeSettings): string | null {
	mkdirSync(dirname(path), { recursive: true });
	let backup: string | null = null;
	if (existsSync(path)) {
		backup = `${path}.husk-backup-${new Date().toISOString().replaceAll(":", "-")}`;
		copyFileSync(path, backup);
	}
	writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
	return backup;
}
