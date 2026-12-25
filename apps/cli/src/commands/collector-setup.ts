import * as p from "@clack/prompts";
import { LONG_RETENTION_DAYS, claudeSettings } from "../lib/claude-settings.js";
import { installCollector, installCollectorService } from "../lib/collector.js";
import { pointCollectorAt, readCredentials } from "../lib/credentials.js";
import { resolveReleaseVersion } from "../lib/release.js";
import { handleCancel } from "../lib/ui.js";

/**
 * Offer to install husk-collector, which ships Claude Code, Codex, OpenCode
 * and pi session logs to the server in credentials.json and relays OTel.
 * Returns whether it is installed and running.
 */
export async function setupCollector(version?: string): Promise<boolean> {
	const wanted = await p.confirm({
		message: "Collect agent sessions (Claude Code, Codex, OpenCode, pi) with husk-collector?",
		initialValue: true,
	});
	handleCancel(wanted);
	if (!wanted) return false;

	try {
		if (!(await installCollector(version ?? (await resolveReleaseVersion())))) return false;
		const server = readCredentials()?.url;
		if (server) pointCollectorAt(server);
	} catch (err) {
		p.log.warning(`Could not install husk-collector: ${err instanceof Error ? err.message : err}`);
		return false;
	}
	if (!installCollectorService()) return false;
	await wireClaudeCode();
	return true;
}

/**
 * Point Claude Code's OTel export at the collector. The
 * collector computes the changes (`husk-collector claude-settings`); this
 * asks the questions, shows the list and applies it after a yes.
 */
async function wireClaudeCode(): Promise<void> {
	let plan: ReturnType<typeof claudeSettings>;
	const choices = { replaceEndpoint: false, keepTranscripts: false };
	try {
		plan = claudeSettings(choices);
	} catch (err) {
		p.log.warning(
			`Left Claude Code's settings alone: ${err instanceof Error ? err.message : err}`,
		);
		return;
	}

	if (plan.other_endpoint) {
		const replace = await p.confirm({
			message: `Claude Code already exports OTel to ${plan.other_endpoint}. Send it to the HUSK collector instead?`,
			initialValue: false,
		});
		handleCancel(replace);
		choices.replaceEndpoint = replace;
	}
	if (plan.short_retention !== null) {
		const keep = await p.confirm({
			message: `Claude Code deletes transcripts after ${plan.short_retention} days. Keep them for ${LONG_RETENTION_DAYS} days so HUSK can backfill history?`,
			initialValue: true,
		});
		handleCancel(keep);
		choices.keepTranscripts = keep;
	}
	plan = claudeSettings(choices);

	if (plan.changes.length === 0) {
		p.log.success("Claude Code already sends its telemetry to the collector");
		return;
	}
	p.note(plan.changes.join("\n"), `Changes to ${plan.path}`);
	const apply = await p.confirm({
		message: "Apply these changes to Claude Code's settings?",
		initialValue: true,
	});
	handleCancel(apply);
	if (!apply) return;

	const applied = claudeSettings(choices, true);
	p.log.success(
		`Claude Code settings updated${applied.backup ? ` (previous file: ${applied.backup})` : ""}`,
	);
	p.log.info("Restart running Claude Code sessions to pick up the new settings.");
}
