import * as p from "@clack/prompts";
import { installCollector, installCollectorService } from "../lib/collector.js";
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
	return installCollectorService();
}
