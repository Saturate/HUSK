import * as p from "@clack/prompts";
import { ensureBun } from "../lib/bun.js";
import {
	hasCollectorService,
	installCollector,
	installCollectorService,
	isCollectorInstalled,
} from "../lib/collector.js";
import { readConfig } from "../lib/config-writer.js";
import { paths } from "../lib/paths.js";
import { resolveReleaseVersion } from "../lib/release.js";
import {
	downloadServer,
	installServerDeps,
	isProcessAlive,
	isServerDownloaded,
	readInstalledVersion,
	readPid,
	recordInstalledVersion,
	waitForHealth,
} from "../lib/server.js";
import { hasService, refreshService, serviceEnvironment } from "../lib/service.js";
import { banner } from "../lib/ui.js";

/**
 * `husk --update`: install the newest server release (or HUSK_VERSION) and the
 * collector that matches it, and restart the login services that exist. A server
 * started without the service keeps running the old version until it is
 * restarted.
 */
export async function updateCommand() {
	banner();
	const version = await resolveReleaseVersion();
	const current = readInstalledVersion();
	const collectorOnly = isCollectorInstalled() && !current && !isServerDownloaded();
	const next = collectorOnly ? "Collector updated." : await updateServer(version, current);
	if (isCollectorInstalled() && (await installCollector(version)) && hasCollectorService()) {
		installCollectorService();
	}
	p.outro(next);
}

async function updateServer(version: string, current: string | undefined): Promise<string> {
	if (current === version) return `Server ${version} is already installed.`;

	const bunPath = await ensureBun();
	await downloadServer(version);
	await installServerDeps(bunPath);
	p.log.success(`Server ${version} installed${current ? ` (was ${current})` : ""}`);

	if (hasService()) {
		const port = Number(
			serviceEnvironment().HUSK_PORT ?? readConfig(paths.config)?.server?.port ?? 3000,
		);
		if (!refreshService(bunPath, paths.config) || !(await waitForHealth(port))) {
			throw new Error(`Server ${version} is installed but did not start. Check ${paths.log}`);
		}
		recordInstalledVersion(version);
		return "Restarted the HUSK service on the new version.";
	}
	recordInstalledVersion(version);
	const pid = readPid();
	return pid && isProcessAlive(pid)
		? "Restart HUSK to use it: `husk stop` then `husk`."
		: "Start it with `husk`.";
}
