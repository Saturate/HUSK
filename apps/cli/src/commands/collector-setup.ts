import * as p from "@clack/prompts";
import {
	LONG_RETENTION_DAYS,
	RELAY_ENDPOINT,
	claudeSettingsPath,
	planClaudeSettings,
	readClaudeSettings,
	writeClaudeSettings,
} from "../lib/claude-settings.js";
import { installCollector, installCollectorService } from "../lib/collector.js";
import { paths } from "../lib/paths.js";
import { resolveReleaseTag } from "../lib/release.js";
import { handleCancel } from "../lib/ui.js";

/**
 * Offer to install husk-collector, which ships Claude Code, Codex, OpenCode
 * and pi session logs to the server in credentials.json and relays OTel.
 * Returns whether it is installed and running.
 */
export async function setupCollector(tag?: string): Promise<boolean> {
	const wanted = await p.confirm({
		message: "Collect agent sessions (Claude Code, Codex, OpenCode, pi) with husk-collector?",
		initialValue: true,
	});
	handleCancel(wanted);
	if (!wanted) return false;

	try {
		if (!(await installCollector(tag ?? (await resolveReleaseTag())))) return false;
	} catch (err) {
		p.log.warning(`Could not install husk-collector: ${err instanceof Error ? err.message : err}`);
		return false;
	}
	if (!installCollectorService()) return false;
	await wireClaudeCode();
	return true;
}

/**
 * Point Claude Code's OTel export and status line at the collector. Shows the
 * changes and asks first; the previous settings.json is kept as a backup.
 */
async function wireClaudeCode(): Promise<void> {
	const path = claudeSettingsPath();
	let current: ReturnType<typeof readClaudeSettings>;
	try {
		current = readClaudeSettings(path);
	} catch (err) {
		p.log.warning(
			`Left ${path} alone: it isn't in the expected shape (${err instanceof Error ? err.message : err}).`,
		);
		return;
	}
	const plan = planClaudeSettings(current, paths.collector);
	const settings = plan.settings;
	const changes = [...plan.changes];

	if (plan.otherEndpoint) {
		const replace = await p.confirm({
			message: `Claude Code already exports OTel to ${plan.otherEndpoint}. Send it to the HUSK collector instead?`,
			initialValue: false,
		});
		handleCancel(replace);
		if (replace) {
			settings.env = { ...settings.env, OTEL_EXPORTER_OTLP_ENDPOINT: RELAY_ENDPOINT };
			changes.push(`env.OTEL_EXPORTER_OTLP_ENDPOINT=${RELAY_ENDPOINT} (was ${plan.otherEndpoint})`);
		}
	}

	if (plan.shortRetention !== null) {
		const keep = await p.confirm({
			message: `Claude Code deletes transcripts after ${plan.shortRetention} days. Keep them for ${LONG_RETENTION_DAYS} days so HUSK can backfill history?`,
			initialValue: true,
		});
		handleCancel(keep);
		if (keep) {
			settings.cleanupPeriodDays = LONG_RETENTION_DAYS;
			changes.push(`cleanupPeriodDays=${LONG_RETENTION_DAYS}`);
		}
	}

	if (changes.length === 0) {
		p.log.success("Claude Code already sends its telemetry to the collector");
		return;
	}
	p.note(changes.join("\n"), `Changes to ${path}`);
	const apply = await p.confirm({ message: "Apply these changes to Claude Code's settings?", initialValue: true });
	handleCancel(apply);
	if (!apply) return;

	const backup = writeClaudeSettings(path, settings);
	p.log.success(`Claude Code settings updated${backup ? ` (previous file: ${backup})` : ""}`);
	p.log.info("Restart running Claude Code sessions to pick up the new settings.");
}
