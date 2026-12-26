import type { SkillFinding, SkillReport } from "@husk/contracts";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api";
import { EmptyState } from "../components/empty-state";
import { PageHeader } from "../components/page-header";
import { Badge } from "../components/ui/badge";
import { Segmented } from "../components/ui/segmented";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "../components/ui/table";
import { relativeTime } from "../lib/utils";

const RANGES = { "30d": 30, "90d": 90, "1y": 365 } as const;
type Range = keyof typeof RANGES;
const RANGE_OPTIONS: { value: Range; label: string }[] = [
	{ value: "30d", label: "30d" },
	{ value: "90d", label: "90d" },
	{ value: "1y", label: "1y" },
];

type Filter = "all" | "problems" | "unused";
const FILTERS: Record<Filter, (s: SkillReport) => boolean> = {
	all: () => true,
	problems: (s) => problemsOf(s).length > 0,
	unused: isUnused,
};

const RULE_LABEL: Record<SkillFinding["rule"], string> = {
	"no-description": "No description",
	"long-description": "Long description",
	"no-trigger": "No trigger",
	"too-long": "Too long",
	"broken-link": "Broken link",
	overlap: "Overlap",
	unused: "Unused",
};

function problemsOf(s: SkillReport): SkillFinding[] {
	return s.findings.filter((f) => f.rule !== "unused");
}

function isUnused(s: SkillReport): boolean {
	return s.findings.some((f) => f.rule === "unused");
}

function originOf(s: SkillReport): string {
	if (!s.installed) return "Not found on disk";
	return s.installed.plugin ? `Plugin ${s.installed.plugin}` : "Yours";
}

function SkillRow({ skill }: { skill: SkillReport }) {
	return (
		<TableRow>
			<TableCell className="max-w-xl align-top">
				<div className="flex flex-wrap items-baseline gap-x-2">
					<span className="font-medium">{skill.name}</span>
					<span className="text-xs text-muted-foreground">{originOf(skill)}</span>
				</div>
				{skill.installed?.description && (
					<p
						className="mt-0.5 line-clamp-1 text-xs text-muted-foreground"
						title={skill.installed.description}
					>
						{skill.installed.description}
					</p>
				)}
				{skill.findings.length > 0 && (
					<ul className="mt-1.5 space-y-1">
						{skill.findings.map((f) => (
							<li key={f.rule} className="flex items-baseline gap-2 text-xs">
								<Badge
									variant={f.rule === "unused" ? "outline" : "secondary"}
									className="shrink-0 whitespace-nowrap"
								>
									{RULE_LABEL[f.rule]}
								</Badge>
								<span className="text-muted-foreground">{f.message}</span>
							</li>
						))}
					</ul>
				)}
			</TableCell>
			<TableCell className="text-right align-top tabular-nums">
				{skill.called_by_agent.toLocaleString()}
			</TableCell>
			<TableCell className="text-right align-top tabular-nums">
				{skill.typed_by_user.toLocaleString()}
			</TableCell>
			<TableCell className="text-right align-top tabular-nums">
				{skill.failed.toLocaleString()}
			</TableCell>
			<TableCell className="text-right align-top tabular-nums">
				{skill.sessions.toLocaleString()}
			</TableCell>
			<TableCell className="text-right align-top tabular-nums">
				{skill.installed?.lines.toLocaleString() ?? "–"}
			</TableCell>
			<TableCell className="whitespace-nowrap text-right align-top text-muted-foreground">
				{skill.last_used_at ? relativeTime(skill.last_used_at) : "–"}
			</TableCell>
		</TableRow>
	);
}

export function SkillsPage() {
	const [range, setRange] = useState<Range>("90d");
	const [filter, setFilter] = useState<Filter>("all");
	const query = useQuery({
		queryKey: ["skills", range],
		queryFn: () => api.getSkills(RANGES[range]),
	});
	const skills = query.data ?? [];
	const shown = skills.filter(FILTERS[filter]);
	const count = (f: Filter) => skills.filter(FILTERS[f]).length;

	return (
		<>
			<PageHeader
				title="Skills"
				meta={skills.length > 0 ? skills.length : undefined}
				actions={
					<>
						<Segmented
							label="Show"
							value={filter}
							onChange={setFilter}
							options={[
								{ value: "all", label: "All" },
								{ value: "problems", label: `Problems ${count("problems")}` },
								{ value: "unused", label: `Unused ${count("unused")}` },
							]}
						/>
						<Segmented
							label="Usage range"
							value={range}
							onChange={setRange}
							options={RANGE_OPTIONS}
						/>
					</>
				}
			/>
			{query.isLoading ? (
				<p className="text-sm text-muted-foreground">Loading skills...</p>
			) : query.isLoadingError ? (
				<p className="text-sm text-destructive">Could not load skills.</p>
			) : shown.length === 0 ? (
				<EmptyState
					title={skills.length === 0 ? "No skills yet" : "Nothing here"}
					hint={
						skills.length === 0
							? "husk-collector lists your Claude Code skills within a few minutes of starting."
							: "No skill matches this filter in the chosen range."
					}
				/>
			) : (
				<div className="overflow-x-auto rounded-lg border bg-card">
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>Skill</TableHead>
								<TableHead className="text-right">By agent</TableHead>
								<TableHead className="text-right">Typed</TableHead>
								<TableHead className="text-right">Failed</TableHead>
								<TableHead className="text-right">Sessions</TableHead>
								<TableHead className="text-right">Lines</TableHead>
								<TableHead className="text-right">Last used</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{shown.map((s) => (
								<SkillRow key={s.name} skill={s} />
							))}
						</TableBody>
					</Table>
				</div>
			)}
		</>
	);
}
