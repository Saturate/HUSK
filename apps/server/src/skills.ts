import { type InstalledSkill, type SkillReport, installedSkillSchema } from "@husk/contracts";
import { z } from "zod";
import { getDb } from "./db.js";
import { lintSkills } from "./skill-lint.js";
import type { SkillCallRow } from "./telemetry.js";

const TYPED_COMMAND = /<command-name>\/?([^<\s]+)\s*<\/command-name>/;
const CALLED_SKILL = /"(?:skill|name|id)"\s*:\s*"([^"]+)"/;

export function saveSkillInventory(userId: string, host: string, skills: InstalledSkill[]): void {
	getDb()
		.query(
			`INSERT INTO skill_inventories (user_id, host, skills) VALUES (?, ?, ?)
			 ON CONFLICT (user_id, host) DO UPDATE SET skills = excluded.skills, updated_at = datetime('now')`,
		)
		.run(userId, host, JSON.stringify(skills));
}

type InstalledOnHosts = InstalledSkill & { hosts: string[] };

function installedSkills(userId: string): Map<string, InstalledOnHosts> {
	const rows = getDb()
		.query<{ host: string; skills: string }, [string]>(
			"SELECT host, skills FROM skill_inventories WHERE user_id = ? ORDER BY updated_at DESC, host",
		)
		.all(userId);
	const byName = new Map<string, InstalledOnHosts>();
	for (const row of rows) {
		for (const skill of z.array(installedSkillSchema).parse(JSON.parse(row.skills))) {
			const known = byName.get(skill.name);
			if (known) known.hosts.push(row.host);
			else byName.set(skill.name, { ...skill, hosts: [row.host] });
		}
	}
	return byName;
}

export function skillReports(userId: string, calls: SkillCallRow[], days: number): SkillReport[] {
	const installed = installedSkills(userId);
	const findings = lintSkills([...installed.values()]);
	const reports = new Map<string, SkillReport & { traces: Set<string> }>();
	const reportFor = (name: string) => {
		const known = reports.get(name);
		if (known) return known;
		const fresh = {
			name,
			installed: installed.get(name) ?? null,
			called_by_agent: 0,
			typed_by_user: 0,
			failed: 0,
			sessions: 0,
			last_used_at: null,
			findings: findings.get(name) ?? [],
			traces: new Set<string>(),
		};
		reports.set(name, fresh);
		return fresh;
	};
	for (const name of installed.keys()) reportFor(name);

	const count = (name: string, call: SkillCallRow, by: "called_by_agent" | "typed_by_user") => {
		const report = reportFor(name);
		report[by]++;
		if (call.status === "error") report.failed++;
		report.traces.add(call.trace_id);
		if (report.last_used_at === null || call.started_at > report.last_used_at) {
			report.last_used_at = call.started_at;
		}
	};
	for (const call of calls) {
		if (call.kind === "prompt") continue;
		const name = CALLED_SKILL.exec(call.input_summary)?.[1];
		if (name) count(name, call, "called_by_agent");
	}
	for (const call of calls) {
		if (call.kind !== "prompt") continue;
		const name = TYPED_COMMAND.exec(call.input_summary)?.[1];
		if (name && reports.has(name)) count(name, call, "typed_by_user");
	}

	return [...reports.values()]
		.map(({ traces, ...report }) => {
			const unused = report.installed !== null && report.last_used_at === null;
			return {
				...report,
				sessions: traces.size,
				findings: unused
					? [...report.findings, { rule: "unused" as const, message: `Not used in ${days} days` }]
					: report.findings,
			};
		})
		.sort(
			(a, b) =>
				b.called_by_agent + b.typed_by_user - (a.called_by_agent + a.typed_by_user) ||
				a.name.localeCompare(b.name),
		);
}
