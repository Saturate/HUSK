import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { type RateLimit, type SourceSummary, api } from "../api";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "../components/ui/table";
import { agentLabel, rateWindowLabel, sourceLabel } from "../lib/agents";
import { formatBytes, formatCost } from "../lib/format";
import { relativeTime } from "../lib/utils";

function UsageBar({ limit }: { limit: RateLimit }) {
	// A sample older than its window's reset no longer says anything about now.
	const reset = limit.resets_at !== null && Date.parse(limit.resets_at) < Date.now();
	const pct = reset ? 0 : Math.min(Math.max(limit.used_percent, 0), 100);
	return (
		<div className="space-y-1">
			<div className="flex items-baseline justify-between gap-3 text-sm">
				<span>{rateWindowLabel(limit.window)}</span>
				<span className="font-medium tabular-nums">{pct.toFixed(0)}%</span>
			</div>
			<div className="h-2 overflow-hidden rounded bg-muted" aria-hidden="true">
				<div
					className={pct >= 90 ? "h-full bg-destructive" : "h-full bg-primary"}
					style={{ width: `${pct}%` }}
				/>
			</div>
			<p className="text-xs text-muted-foreground">
				{limit.limit_usd !== null && limit.used_usd !== null
					? `${formatCost(limit.used_usd)} of ${formatCost(limit.limit_usd)} · `
					: ""}
				{reset
					? `window reset ${relativeTime(limit.resets_at)}, no sample since`
					: limit.resets_at
						? `resets ${relativeTime(limit.resets_at)}`
						: ""}
				{` · seen ${relativeTime(limit.observed_at)}`}
			</p>
		</div>
	);
}

function UsageLimits() {
	const query = useQuery({ queryKey: ["telemetry", "rate-limits"], queryFn: api.getRateLimits });
	const limits = query.data ?? [];
	if (limits.length === 0) return null;
	const byAgent = new Map<string, RateLimit[]>();
	for (const l of limits) byAgent.set(l.agent, [...(byAgent.get(l.agent) ?? []), l]);

	return (
		<div className="mb-6 grid gap-4 sm:grid-cols-2">
			{[...byAgent].map(([agent, windows]) => (
				<Card key={agent}>
					<CardHeader className="pb-2">
						<CardTitle className="text-base">{agentLabel(agent)} usage limits</CardTitle>
					</CardHeader>
					<CardContent className="space-y-3">
						{windows.map((w) => (
							<UsageBar key={w.window} limit={w} />
						))}
					</CardContent>
				</Card>
			))}
		</div>
	);
}

function groupByHost(rows: SourceSummary[]): [string, SourceSummary[]][] {
	const groups = new Map<string, SourceSummary[]>();
	for (const r of rows) {
		const key = r.username ? `${r.username} @ ${r.host}` : r.host;
		groups.set(key, [...(groups.get(key) ?? []), r]);
	}
	return [...groups];
}

export function SourcesPage({ canSeeAll = false }: { canSeeAll?: boolean }) {
	const [allUsers, setAllUsers] = useState(false);
	const query = useQuery({
		queryKey: ["telemetry", "sources", allUsers],
		queryFn: () => api.getSources(allUsers),
	});
	const groups = groupByHost(query.data ?? []);

	return (
		<>
			<div className="mb-6 flex flex-wrap items-center justify-between gap-3">
				<h2 className="text-2xl font-semibold">Sources</h2>
				{canSeeAll && (
					<Button variant="outline" size="sm" onClick={() => setAllUsers(!allUsers)}>
						{allUsers ? "Show only mine" : "Show all users"}
					</Button>
				)}
			</div>

			<UsageLimits />

			{query.isLoading ? (
				<p className="text-sm text-muted-foreground">Loading sources...</p>
			) : query.error ? (
				<p className="text-sm text-destructive">
					{query.error instanceof Error ? query.error.message : "Could not load sources."}
				</p>
			) : groups.length === 0 ? (
				<p className="text-sm text-muted-foreground">
					Nothing collected yet. Start husk-collector on a machine with Claude Code, Codex, OpenCode
					or pi sessions.
				</p>
			) : (
				<div className="space-y-6">
					{groups.map(([host, rows]) => (
						<section key={host}>
							<h3 className="mb-2 text-sm font-medium text-muted-foreground">{host}</h3>
							<div className="overflow-x-auto rounded-lg border">
								<Table>
									<TableHeader>
										<TableRow>
											<TableHead>Source</TableHead>
											<TableHead className="text-right">Sessions / files</TableHead>
											<TableHead className="text-right">Lines</TableHead>
											<TableHead className="text-right">Stored</TableHead>
											<TableHead className="text-right">Last data</TableHead>
										</TableRow>
									</TableHeader>
									<TableBody>
										{rows.map((r) => (
											<TableRow key={`${r.source}-${r.kind}`}>
												<TableCell className="text-sm font-medium">
													{sourceLabel(r.source)}
												</TableCell>
												<TableCell className="text-right text-sm tabular-nums">
													{r.items.toLocaleString()}
												</TableCell>
												<TableCell className="text-right text-sm tabular-nums text-muted-foreground">
													{r.lines === null ? "-" : r.lines.toLocaleString()}
												</TableCell>
												<TableCell className="text-right text-sm tabular-nums text-muted-foreground">
													{formatBytes(r.bytes)}
												</TableCell>
												<TableCell className="text-right text-sm text-muted-foreground">
													{relativeTime(r.last_seen)}
												</TableCell>
											</TableRow>
										))}
									</TableBody>
								</Table>
							</div>
						</section>
					))}
				</div>
			)}
		</>
	);
}
