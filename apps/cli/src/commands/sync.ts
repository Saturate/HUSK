import { execFileSync } from "node:child_process";
import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import * as p from "@clack/prompts";
import { isCollectorInstalled } from "../lib/collector.js";
import { readCredentials } from "../lib/credentials.js";
import { paths } from "../lib/paths.js";
import { banner } from "../lib/ui.js";

interface MemoryFile {
	path: string;
	name: string;
	type: string;
	description: string;
	content: string;
	project: string | null;
	modified_at: string;
	origin_session_id: string | null;
	source_file: string;
}

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
	const match = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
	if (!match) return { meta: {}, body: raw };

	const meta: Record<string, string> = {};
	for (const line of match[1].split("\n")) {
		const trimmed = line.trim();
		const idx = trimmed.indexOf(":");
		if (idx > 0) {
			const key = trimmed.slice(0, idx).trim();
			const value = trimmed.slice(idx + 1).trim();
			if (value) meta[key] = value;
		}
	}
	return { meta, body: match[2].trim() };
}

/**
 * A remote URL's path, as husk-collector names projects: owner/repo, or
 * org/project/repo for Azure DevOps.
 */
export function normalizeRemote(url: string): string | null {
	const trimmed = url.trim();
	if (!trimmed) return null;
	let path: string;
	const scheme = trimmed.indexOf("://");
	if (scheme >= 0) {
		const afterHost = trimmed.slice(scheme + 3).indexOf("/");
		if (afterHost < 0) return null;
		path = trimmed.slice(scheme + 3 + afterHost + 1);
	} else if (trimmed.includes(":")) {
		path = trimmed.slice(trimmed.indexOf(":") + 1).replace(/^v3\//, "");
	} else {
		path = trimmed;
	}
	path = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
	if (!path) return null;
	try {
		return decodeURIComponent(path);
	} catch {
		return path;
	}
}

const CWD_SCAN_LINES = 200;
/** Transcripts can be hundreds of MB; the cwd is near the top. */
const CWD_SCAN_BYTES = 256 * 1024;

function readHead(path: string): string {
	const fd = openSync(path, "r");
	try {
		const buf = Buffer.alloc(CWD_SCAN_BYTES);
		const n = readSync(fd, buf, 0, CWD_SCAN_BYTES, 0);
		return buf.subarray(0, n).toString("utf-8");
	} finally {
		closeSync(fd);
	}
}

/** The directory Claude Code sessions in this project folder ran in, from their transcripts. */
function sessionCwd(projectDir: string): string | null {
	let files: string[];
	try {
		files = readdirSync(projectDir).filter((f) => f.endsWith(".jsonl"));
	} catch {
		return null;
	}
	for (const file of files) {
		const lines = readHead(join(projectDir, file)).split("\n", CWD_SCAN_LINES);
		for (const line of lines) {
			try {
				const parsed: unknown = JSON.parse(line);
				if (typeof parsed === "object" && parsed !== null && "cwd" in parsed && typeof parsed.cwd === "string") {
					return parsed.cwd;
				}
			} catch {
				// Partial or non-JSON line.
			}
		}
	}
	return null;
}

/** The git remote of the directory a Claude project folder's sessions ran in, else that directory's name. */
export function projectForClaudeDir(projectDir: string): string | null {
	const cwd = sessionCwd(projectDir);
	if (!cwd) return null;
	try {
		const remote = execFileSync("git", ["-C", cwd, "remote", "get-url", "origin"], {
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 2000,
		})
			.toString()
			.trim();
		const name = normalizeRemote(remote);
		if (name) return name;
	} catch {
		// Not a repository, no origin, or the directory is gone.
	}
	return basename(cwd) || null;
}

function discoverClaudeMemories(): MemoryFile[] {
	const claudeDir = join(homedir(), ".claude", "projects");
	const memories: MemoryFile[] = [];

	let projectDirs: string[];
	try {
		projectDirs = readdirSync(claudeDir);
	} catch {
		return memories;
	}

	for (const dir of projectDirs) {
		const memoryDir = join(claudeDir, dir, "memory");
		try {
			if (!statSync(memoryDir).isDirectory()) continue;
		} catch {
			continue;
		}

		const files = readdirSync(memoryDir).filter(
			(f) => f.endsWith(".md") && f !== "MEMORY.md",
		);

		for (const file of files) {
			const filePath = join(memoryDir, file);
			const raw = readFileSync(filePath, "utf-8");
			const { meta, body } = parseFrontmatter(raw);

			if (!body) continue;

			const mtime = statSync(filePath).mtime.toISOString();
			memories.push({
				path: filePath,
				name: meta.name ?? basename(file, ".md"),
				type: meta.type ?? "project",
				description: meta.description ?? "",
				content: body,
				project: projectForClaudeDir(join(claudeDir, dir)),
				modified_at: mtime,
				origin_session_id: meta.originSessionId ?? null,
				source_file: file,
			});
		}
	}

	return memories;
}

function memoryTypeFromClaude(type: string): string {
	const map: Record<string, string> = {
		user: "fact",
		feedback: "lesson",
		project: "fact",
		reference: "fact",
	};
	return map[type] ?? "fact";
}

function scopeFromType(type: string): "session" | "project" | "global" {
	if (type === "user" || type === "feedback") return "global";
	if (type === "reference") return "global";
	return "project";
}

/**
 * Import Claude Code memory files, then let husk-collector send any session
 * logs it hasn't shipped yet (it resumes from its own cursors).
 */
export async function syncCommand(opts?: { dryRun?: boolean }) {
	const dryRun = opts?.dryRun ?? false;
	banner();
	await syncMemories(dryRun);
	runBackfill(dryRun);
}

function runBackfill(dryRun: boolean): void {
	if (!isCollectorInstalled()) {
		p.log.info("husk-collector isn't installed, so session logs weren't synced. Run `husk collector` to add it.");
		return;
	}
	p.log.step(dryRun ? "Counting unsent session logs..." : "Sending unsent session logs...");
	try {
		execFileSync(paths.collector, dryRun ? ["backfill", "--dry-run"] : ["backfill"], {
			stdio: "inherit",
			env: { ...process.env, HUSK_HOME: paths.home },
		});
	} catch {
		p.log.error(`husk-collector backfill failed; see the output above or ${paths.collectorLog}`);
		process.exitCode = 1;
	}
}

async function syncMemories(dryRun: boolean): Promise<void> {
	p.intro(dryRun ? "Sync (dry run)" : "Sync Claude Code memories to HUSK");

	const memories = discoverClaudeMemories();

	if (memories.length === 0) {
		p.log.info("No Claude Code memories found to sync.");
		p.outro("");
		return;
	}

	const projects = new Set(memories.map((m) => m.project).filter(Boolean));
	p.log.info(`Found ${memories.length} memories across ${projects.size} projects`);

	if (dryRun) {
		for (const mem of memories) {
			const scope = scopeFromType(mem.type);
			const type = memoryTypeFromClaude(mem.type);
			p.log.info(`[${type}] ${mem.name} (${scope}${mem.project ? ` · ${mem.project}` : ""}) — ${mem.content.length} chars`);
		}
		p.outro(`Dry run: ${memories.length} memories would be synced`);
		return;
	}

	const envUrl = process.env.HUSK_URL;
	const envKey = process.env.HUSK_API_KEY;
	const creds = envUrl && envKey
		? { url: envUrl, apiKey: envKey, username: "env" }
		: readCredentials();
	if (!creds) {
		p.log.error("No credentials found. Set HUSK_URL + HUSK_API_KEY or run `husk init`.");
		process.exit(1);
	}

	try {
		const res = await fetch(`${creds.url}/health`);
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
	} catch {
		p.log.error(`Cannot reach HUSK at ${creds.url}`);
		process.exit(1);
	}

	let imported = 0;
	let duplicates = 0;
	let errors = 0;

	for (const mem of memories) {
		const scope = scopeFromType(mem.type);

		try {
			const res = await fetch(`${creds.url}/ingest`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${creds.apiKey}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					summary: mem.content,
					scope,
					git_remote: mem.project,
					title: mem.description || mem.name,
					memory_type: memoryTypeFromClaude(mem.type),
					created_at: mem.modified_at,
					metadata: {
						source: "claude_code_sync",
						claude_name: mem.name,
						claude_type: mem.type,
						origin_session_id: mem.origin_session_id,
						source_file: mem.source_file,
						source_path: mem.path,
					},
				}),
			});

			if (res.ok) {
				const data = (await res.json()) as { duplicate?: boolean; id?: string };
				if (data.duplicate) {
					duplicates++;
					p.log.warn(`${mem.name} (duplicate)`);
				} else {
					imported++;
					p.log.success(`${mem.name} (${scope}${mem.project ? ` · ${mem.project}` : ""})`);
				}
			} else if (res.status === 429) {
				p.log.warn(`${mem.name}: rate limited, waiting...`);
				await new Promise((r) => setTimeout(r, 2000));
				errors++;
			} else {
				errors++;
				try {
					const err = (await res.json()) as { error?: string };
					p.log.error(`${mem.name}: ${err.error ?? res.statusText}`);
				} catch {
					p.log.error(`${mem.name}: HTTP ${res.status}`);
				}
			}
			await new Promise((r) => setTimeout(r, 100));
		} catch (err) {
			errors++;
			p.log.error(`${mem.name}: ${err instanceof Error ? err.message : "failed"}`);
		}
	}

	p.outro(`Done: ${imported} imported, ${duplicates} duplicates, ${errors} errors`);
}
