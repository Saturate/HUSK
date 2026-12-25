import * as p from "@clack/prompts";
import { readCredentials } from "../lib/credentials.js";
import { readInstalledVersion } from "../lib/server.js";
import { banner } from "../lib/ui.js";
import { setupCollector } from "./collector-setup.js";

/** `husk collector`: add husk-collector to a machine that already has a HUSK server or key. */
export async function collectorCommand() {
	banner();
	const creds = readCredentials();
	if (!creds) throw new Error("No HUSK server is set up on this machine. Run `husk init` first.");
	p.log.info(`Sessions go to ${creds.url}`);
	const server = readInstalledVersion();
	const releasedServer = server?.startsWith("v") ? server : undefined;
	if (!(await setupCollector(releasedServer))) {
		p.outro("The collector is not running.");
		process.exitCode = 1;
		return;
	}
	p.outro("The collector is running.");
}
