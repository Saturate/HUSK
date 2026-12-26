import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
	createWriteStream,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import * as p from "@clack/prompts";
import { paths } from "./paths.js";
import { assetUrl, downloadVerified, resolveReleaseVersion } from "./release.js";
import { withSpinner } from "./ui.js";


interface VersionInfo {
	version: string;
	downloadedAt: string;
}

export function isServerDownloaded(): boolean {
	return existsSync(join(paths.serverApp, "src", "index.ts"));
}

export function recordInstalledVersion(version: string): void {
	const info: VersionInfo = { version, downloadedAt: new Date().toISOString() };
	writeFileSync(paths.version, JSON.stringify(info, null, 2));
}

/** The installed server's version, such as `v1.2.0`, so the collector matches it. */
export function readInstalledVersion(): string | undefined {
	return readVersionInfo()?.version;
}

function readVersionInfo(): VersionInfo | null {
	try {
		return JSON.parse(readFileSync(paths.version, "utf-8"));
	} catch {
		return null;
	}
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function progressBar(ratio: number, width = 20): string {
	const clamped = Math.max(0, Math.min(1, ratio || 0));
	const filled = Math.round(clamped * width);
	return "\u2588".repeat(filled) + "\u2591".repeat(width - filled);
}

/** Download and unpack a server release, replacing any previous install. */
export async function downloadServer(version: string): Promise<void> {
	await withSpinner(`Downloading HUSK server ${version}...`, async () => {
		const parent = dirname(paths.server);
		mkdirSync(parent, { recursive: true });
		const staging = mkdtempSync(join(parent, "server-"));
		try {
			const tarPath = join(staging, "server.tar.gz");
			await downloadVerified(assetUrl(version, `husk-server-${version.replace(/^v/, "")}.tar.gz`), tarPath);
			execFileSync("tar", ["xzf", tarPath, "--strip-components=1", "-C", staging], {
				stdio: "pipe",
			});
			unlinkSync(tarPath);
			rmSync(paths.version, { force: true });
			rmSync(paths.server, { recursive: true, force: true });
			renameSync(staging, paths.server);
		} catch (error) {
			rmSync(staging, { recursive: true, force: true });
			throw error;
		}
	});
}

/** Production dependencies of the server only, pinned by the release's lockfile. */
export async function installServerDeps(bunPath: string): Promise<void> {
	if (!existsSync(join(paths.serverApp, "package.json"))) {
		throw new Error(`Server package.json not found at ${paths.serverApp}. Download may have failed.`);
	}
	await withSpinner("Installing server dependencies...", async () => {
		execFileSync(
			bunPath,
			["install", "--frozen-lockfile", "--production", "--filter", "@husk/server"],
			{ cwd: paths.server, stdio: "pipe", env: { ...process.env, NODE_ENV: "production" } },
		);
	});
}

export async function ensureServer(bunPath: string): Promise<void> {
	const installed = readInstalledVersion();
	if (isServerDownloaded() && installed) {
		p.log.success(`Server ${installed} ready`);
		return;
	}

	const version = await resolveReleaseVersion();
	await downloadServer(version);
	await installServerDeps(bunPath);
	recordInstalledVersion(version);
	p.log.success("Server downloaded and ready");
}

export function startServerForeground(
	bunPath: string,
	configPath: string,
): ChildProcess {
	const serverDir = paths.serverApp;
	const child = spawn(bunPath, ["run", "src/index.ts"], {
		cwd: serverDir,
		stdio: "inherit",
		env: {
			...process.env,
			HUSK_CONFIG: configPath,
		},
	});
	return child;
}

export function startServerDaemon(
	bunPath: string,
	configPath: string,
): number {
	const serverDir = paths.serverApp;

	mkdirSync(paths.home, { recursive: true });

	const child = spawn(bunPath, ["run", "src/index.ts"], {
		cwd: serverDir,
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
		env: {
			...process.env,
			HUSK_CONFIG: configPath,
		},
	});

	// Pipe stdout/stderr to log file
	const logStream = createWriteStream(paths.log, { flags: "a" });
	child.stdout?.pipe(logStream);
	child.stderr?.pipe(logStream);

	child.unref();

	const pid = child.pid;
	if (pid) {
		writeFileSync(paths.pid, String(pid));
	}

	return pid ?? -1;
}

export async function waitForHealth(
	port: number,
	timeoutMs = 30000,
): Promise<boolean> {
	const start = Date.now();
	const url = `http://localhost:${port}/health`;

	while (Date.now() - start < timeoutMs) {
		try {
			const res = await fetch(url);
			if (res.ok) return true;
		} catch {
			// Server not ready yet
		}
		await new Promise((r) => setTimeout(r, 500));
	}
	return false;
}

export function readPid(): number | null {
	try {
		const pid = parseInt(readFileSync(paths.pid, "utf-8").trim(), 10);
		return Number.isNaN(pid) ? null : pid;
	} catch {
		return null;
	}
}

export function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

export function cleanPidFile(): void {
	try {
		unlinkSync(paths.pid);
	} catch {
		// ignore
	}
}
