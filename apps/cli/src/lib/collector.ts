import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { dirname, join } from "node:path";
import * as p from "@clack/prompts";
import { paths } from "./paths.js";
import { assetUrl, collectorTarget, downloadVerified } from "./release.js";
import { escapeXml, installedEnvironment, launchctlBootout, launchctlBootstrap } from "./service.js";
import { withSpinner } from "./ui.js";

const LABEL = "io.husk.collector";

const AGENT_FOLDER_VARIABLES = [
	"CLAUDE_CONFIG_DIR",
	"CODEX_HOME",
	"PI_CODING_AGENT_DIR",
	"PI_CODING_AGENT_SESSION_DIR",
	"XDG_DATA_HOME",
];

type Env = Record<string, string | undefined>;

/** A login service doesn't inherit the shell's variables, so the ones that move an agent's logs are written into it. */
function serviceEnvironment(env: Env): [string, string][] {
	const folders = AGENT_FOLDER_VARIABLES.flatMap((name): [string, string][] => {
		const value = env[name];
		return value ? [[name, value]] : [];
	});
	return [["HUSK_HOME", paths.home], ...folders];
}

/** Download husk-collector for this machine into ~/.husk/bin. False when there is no build for it. */
export async function installCollector(version: string): Promise<boolean> {
	const target = collectorTarget(platform(), arch());
	if (!target) {
		p.log.warning(`No husk-collector build for ${platform()}-${arch()}; session logs won't be collected.`);
		return false;
	}
	const name = `husk-collector-${target}`;
	await withSpinner(`Downloading husk-collector ${version}...`, async () => {
		mkdirSync(paths.bin, { recursive: true });
		const staging = mkdtempSync(join(paths.bin, ".download-"));
		try {
			const tarPath = join(staging, `${name}.tar.gz`);
			await downloadVerified(assetUrl(version, `${name}.tar.gz`), tarPath);
			execFileSync("tar", ["xzf", tarPath, "-C", staging], { stdio: "pipe" });
			const binary = join(staging, name, "husk-collector");
			chmodSync(binary, 0o755);
			renameSync(binary, paths.collector);
		} finally {
			rmSync(staging, { recursive: true, force: true });
		}
	});
	return true;
}

export function hasCollectorService(): boolean {
	return existsSync(paths.collectorPlist) || existsSync(paths.collectorUnit);
}

export function isCollectorInstalled(): boolean {
	return existsSync(paths.collector);
}

export function collectorLaunchdPlist(env: Env = process.env): string {
	const variables = serviceEnvironment(env)
		.map(([name, value]) => `\t\t<key>${name}</key>\n\t\t<string>${escapeXml(value)}</string>`)
		.join("\n");
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${LABEL}</string>
	<key>ProgramArguments</key>
	<array>
		<string>${escapeXml(paths.collector)}</string>
		<string>run</string>
	</array>
	<key>EnvironmentVariables</key>
	<dict>
${variables}
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>StandardOutPath</key>
	<string>${escapeXml(paths.collectorLog)}</string>
	<key>StandardErrorPath</key>
	<string>${escapeXml(paths.collectorLog)}</string>
</dict>
</plist>`;
}

export function collectorSystemdUnit(env: Env = process.env): string {
	const variables = serviceEnvironment(env)
		.map(([name, value]) => `Environment="${name}=${value}"`)
		.join("\n");
	return `[Unit]
Description=HUSK collector (ships AI agent session logs, relays OTel)

[Service]
ExecStart=${paths.collector} run
${variables}
Restart=on-failure
RestartSec=5
StandardOutput=append:${paths.collectorLog}
StandardError=append:${paths.collectorLog}

[Install]
WantedBy=default.target`;
}

/** Run the collector at login and keep it running. */
export function installCollectorService(): boolean {
	try {
		const env = {
			...installedEnvironment(paths.collectorPlist, paths.collectorUnit),
			...process.env,
		};
		if (platform() === "darwin") {
			if (existsSync(paths.collectorPlist)) launchctlBootout(paths.collectorPlist);
			mkdirSync(dirname(paths.collectorPlist), { recursive: true });
			writeFileSync(paths.collectorPlist, collectorLaunchdPlist(env));
			launchctlBootstrap(paths.collectorPlist);
			p.log.success("Collector runs at login (launchd)");
			return true;
		}
		if (platform() === "linux") {
			mkdirSync(dirname(paths.collectorUnit), { recursive: true });
			writeFileSync(paths.collectorUnit, collectorSystemdUnit(env));
			execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "pipe" });
			execFileSync("systemctl", ["--user", "enable", "husk-collector"], { stdio: "pipe" });
			execFileSync("systemctl", ["--user", "restart", "husk-collector"], { stdio: "pipe" });
			p.log.success("Collector runs at login (systemd)");
			return true;
		}
	} catch (err) {
		p.log.warning(`Could not install the collector service: ${err instanceof Error ? err.message : err}`);
	}
	return false;
}
