import * as p from "@clack/prompts";
import { ensureBun } from "../lib/bun.js";
import { resolveReleaseTag } from "../lib/release.js";
import { downloadServer, installServerDeps, isProcessAlive, readInstalledVersion, readPid } from "../lib/server.js";
import { hasService, startService, stopService } from "../lib/service.js";
import { banner } from "../lib/ui.js";

/**
 * `husk --update`: install the latest server release (or HUSK_VERSION) and
 * restart the login service if there is one. A server started without the
 * service keeps running the old version until it is restarted.
 */
export async function updateCommand() {
	banner();
	const bunPath = await ensureBun();
	const current = readInstalledVersion();
	const tag = await resolveReleaseTag();
	if (current === tag) {
		p.outro(`Server ${tag} is already installed.`);
		return;
	}

	await downloadServer(tag);
	await installServerDeps(bunPath);
	p.log.success(`Server ${tag} installed${current ? ` (was ${current})` : ""}`);

	if (hasService()) {
		stopService();
		startService();
		p.outro("Restarted the HUSK service on the new version.");
		return;
	}
	const pid = readPid();
	if (pid && isProcessAlive(pid)) {
		p.outro("Restart HUSK to use it: `husk stop` then `husk`.");
		return;
	}
	p.outro("Start it with `husk`.");
}
