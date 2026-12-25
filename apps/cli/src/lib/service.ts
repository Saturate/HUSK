import { execFileSync, execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { platform } from "node:os";
import * as p from "@clack/prompts";
import { z } from "zod";
import { paths } from "./paths.js";

const LABEL = "io.husk.server";

type Environment = Record<string, string>;

export function escapeXml(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

export function launchdPlist(bunPath: string, configPath: string, kept: Environment = {}): string {
	const serverDir = paths.serverApp;
	const variables = Object.entries({ ...kept, HUSK_CONFIG: configPath })
		.map(
			([name, value]) =>
				`\t\t<key>${escapeXml(name)}</key>\n\t\t<string>${escapeXml(value)}</string>`,
		)
		.join("\n");
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${LABEL}</string>
	<key>ProgramArguments</key>
	<array>
		<string>${escapeXml(bunPath)}</string>
		<string>run</string>
		<string>src/index.ts</string>
	</array>
	<key>WorkingDirectory</key>
	<string>${escapeXml(serverDir)}</string>
	<key>EnvironmentVariables</key>
	<dict>
${variables}
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>StandardOutPath</key>
	<string>${paths.log}</string>
	<key>StandardErrorPath</key>
	<string>${paths.log}</string>
</dict>
</plist>`;
}

export function systemdUnit(bunPath: string, configPath: string, kept: Environment = {}): string {
	const serverDir = paths.serverApp;
	const variables = Object.entries({ ...kept, HUSK_CONFIG: configPath })
		.map(([name, value]) => `Environment="${name}=${value}"`)
		.join("\n");
	return `[Unit]
Description=HUSK Memory Server

[Service]
ExecStart=${bunPath} run src/index.ts
WorkingDirectory=${serverDir}
${variables}
Restart=on-failure
StandardOutput=append:${paths.log}
StandardError=append:${paths.log}

[Install]
WantedBy=default.target`;
}

export function plistEnvironment(path: string): Environment {
	const json = execFileSync("plutil", ["-convert", "json", "-o", "-", path], { encoding: "utf-8" });
	return (
		z
			.object({ EnvironmentVariables: z.record(z.string(), z.string()).optional() })
			.parse(JSON.parse(json)).EnvironmentVariables ?? {}
	);
}

export function unitEnvironment(unit: string): Environment {
	const entries = [...unit.matchAll(/^Environment="?([A-Za-z_]\w*)=(.*?)"?$/gm)];
	return Object.fromEntries(entries.map(([, name = "", value = ""]) => [name, value]));
}

export function installedEnvironment(plist: string, unit: string): Environment {
	if (existsSync(plist)) return plistEnvironment(plist);
	if (existsSync(unit)) return unitEnvironment(readFileSync(unit, "utf-8"));
	return {};
}

/** Variables the installed service runs with. The macOS app keeps its database path, host and port only here. */
export function serviceEnvironment(): Environment {
	return installedEnvironment(paths.launchdPlist, paths.systemdUnit);
}

export function refreshService(bunPath: string, configPath: string): boolean {
	return installService(bunPath, configPath, serviceEnvironment());
}

export function installService(
	bunPath: string,
	configPath: string,
	kept: Environment = {},
): boolean {
	const os = platform();

	try {
		if (os === "darwin") {
			return installLaunchd(bunPath, configPath, kept);
		}
		if (os === "linux") {
			return installSystemd(bunPath, configPath, kept);
		}
		p.log.warning(
			`OS service not supported on ${os}. Use --foreground or manage the process manually.`,
		);
		return false;
	} catch (err) {
		p.log.warning(
			`Failed to install OS service: ${err instanceof Error ? err.message : err}`,
		);
		return false;
	}
}

export function launchctlBootout(plistPath: string): void {
	try {
		const uid = execSync("id -u", { encoding: "utf-8" }).trim();
		execSync(`launchctl bootout gui/${uid} "${plistPath}"`, {
			stdio: "pipe",
		});
	} catch {
		// Fallback for older macOS
		try {
			execSync(`launchctl unload "${plistPath}"`, { stdio: "pipe" });
		} catch {
			// Not loaded, fine
		}
	}
}

export function launchctlBootstrap(plistPath: string): void {
	const uid = execSync("id -u", { encoding: "utf-8" }).trim();
	try {
		execSync(`launchctl bootstrap gui/${uid} "${plistPath}"`, {
			stdio: "pipe",
		});
	} catch {
		// Fallback for older macOS
		execSync(`launchctl load "${plistPath}"`, { stdio: "pipe" });
	}
}

function installLaunchd(bunPath: string, configPath: string, kept: Environment): boolean {
	if (existsSync(paths.launchdPlist)) {
		launchctlBootout(paths.launchdPlist);
	}

	mkdirSync(dirname(paths.launchdPlist), { recursive: true });
	writeFileSync(paths.launchdPlist, launchdPlist(bunPath, configPath, kept));
	launchctlBootstrap(paths.launchdPlist);
	p.log.success("Installed launchd service (starts on boot)");
	return true;
}

function installSystemd(bunPath: string, configPath: string, kept: Environment): boolean {
	mkdirSync(dirname(paths.systemdUnit), { recursive: true });
	writeFileSync(paths.systemdUnit, systemdUnit(bunPath, configPath, kept));
	execSync("systemctl --user daemon-reload", { stdio: "pipe" });
	execSync("systemctl --user enable husk", { stdio: "pipe" });
	execSync("systemctl --user restart husk", { stdio: "pipe" });
	p.log.success("Installed systemd service (starts on boot)");
	return true;
}

export function uninstallService(): boolean {
	const os = platform();

	try {
		if (os === "darwin" && existsSync(paths.launchdPlist)) {
			launchctlBootout(paths.launchdPlist);
			unlinkSync(paths.launchdPlist);
			return true;
		}
		if (os === "linux" && existsSync(paths.systemdUnit)) {
			execSync("systemctl --user stop husk", { stdio: "pipe" });
			execSync("systemctl --user disable husk", { stdio: "pipe" });
			unlinkSync(paths.systemdUnit);
			execSync("systemctl --user daemon-reload", { stdio: "pipe" });
			return true;
		}
	} catch {
		// Best effort
	}
	return false;
}

export function stopService(): boolean {
	const os = platform();
	try {
		if (os === "darwin" && existsSync(paths.launchdPlist)) {
			launchctlBootout(paths.launchdPlist);
			return true;
		}
		if (os === "linux" && existsSync(paths.systemdUnit)) {
			execSync("systemctl --user stop husk", { stdio: "pipe" });
			return true;
		}
	} catch {
		// Not installed
	}
	return false;
}

export function hasService(): boolean {
	return existsSync(paths.launchdPlist) || existsSync(paths.systemdUnit);
}
