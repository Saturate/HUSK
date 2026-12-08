import { Badge } from "@husk/ui/components/ui/badge";
import { Button } from "@husk/ui/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@husk/ui/components/ui/card";
import { formatBytes } from "@husk/ui/lib/format";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { type ClaudeChoices, type CollectorStatus, backend } from "./backend";

const STATUS_KEY = ["desktop", "collector"];

function errorText(err: unknown): string {
	return typeof err === "string"
		? err
		: err instanceof Error
			? err.message
			: "Something went wrong.";
}

function ServiceCard({ status }: { status: CollectorStatus }) {
	const queryClient = useQueryClient();
	const install = useMutation({
		mutationFn: backend.installCollector,
		onSuccess: (s) => queryClient.setQueryData(STATUS_KEY, s),
	});
	const state = !status.installed ? "Not installed" : status.running ? "Running" : "Stopped";
	return (
		<Card>
			<CardHeader className="flex flex-row items-center justify-between space-y-0">
				<CardTitle className="text-base">husk-collector</CardTitle>
				<Badge variant={status.running ? "default" : "secondary"}>{state}</Badge>
			</CardHeader>
			<CardContent className="space-y-3 text-sm">
				<p className="text-muted-foreground">
					Ships your agents' session logs to the server and relays their OpenTelemetry exports. It
					runs at login, also while this app is closed.
				</p>
				{status.spool_bytes > 0 && (
					<p>Waiting to send while the server is unreachable: {formatBytes(status.spool_bytes)}</p>
				)}
				<p className="text-xs text-muted-foreground">Log: {status.log_path}</p>
				<Button size="sm" onClick={() => install.mutate()} disabled={install.isPending}>
					{status.installed ? "Reinstall and restart" : "Install and start"}
				</Button>
				{install.isError && (
					<p className="text-destructive-foreground">{errorText(install.error)}</p>
				)}
			</CardContent>
		</Card>
	);
}

function ToolsCard({ status }: { status: CollectorStatus }) {
	const queryClient = useQueryClient();
	const toggle = useMutation({
		mutationFn: (t: { name: string; enabled: boolean }) => backend.setTool(t.name, t.enabled),
		onSuccess: (s) => queryClient.setQueryData(STATUS_KEY, s),
	});
	return (
		<Card>
			<CardHeader>
				<CardTitle className="text-base">Tools</CardTitle>
			</CardHeader>
			<CardContent className="space-y-3">
				{status.tools.map((tool) => (
					<label key={tool.name} className="flex items-center justify-between gap-4 text-sm">
						<span>
							<span className="font-medium">{tool.label}</span>
							<span className="block text-xs text-muted-foreground">
								{!tool.detected
									? "Not found on this Mac"
									: tool.files > 0
										? `${tool.files.toLocaleString()} files, ${tool.files_pending.toLocaleString()} with unsent data`
										: "Found"}
							</span>
						</span>
						<input
							type="checkbox"
							checked={tool.enabled}
							disabled={toggle.isPending}
							onChange={(e) => toggle.mutate({ name: tool.name, enabled: e.target.checked })}
							aria-label={`Collect ${tool.label} sessions`}
						/>
					</label>
				))}
				{toggle.isError && (
					<p className="text-sm text-destructive-foreground">{errorText(toggle.error)}</p>
				)}
			</CardContent>
		</Card>
	);
}

function ClaudeCodeCard() {
	const [choices, setChoices] = useState<ClaudeChoices>({
		replaceEndpoint: false,
		keepTranscripts: true,
	});
	const [backup, setBackup] = useState<string | null>(null);
	const queryClient = useQueryClient();
	const plan = useQuery({
		queryKey: ["desktop", "claude-settings", choices],
		queryFn: () => backend.claudeSettings(choices, false),
	});
	const apply = useMutation({
		mutationFn: () => backend.claudeSettings(choices, true),
		onSuccess: (r) => {
			setBackup(r.backup);
			queryClient.invalidateQueries({ queryKey: ["desktop", "claude-settings"] });
		},
	});

	return (
		<Card>
			<CardHeader>
				<CardTitle className="text-base">Claude Code</CardTitle>
			</CardHeader>
			<CardContent className="space-y-3 text-sm">
				{plan.isError && <p className="text-destructive-foreground">{errorText(plan.error)}</p>}
				{plan.data && (
					<>
						{plan.data.other_endpoint && (
							<label className="flex items-start gap-2">
								<input
									type="checkbox"
									className="mt-1"
									checked={choices.replaceEndpoint}
									onChange={(e) => setChoices({ ...choices, replaceEndpoint: e.target.checked })}
								/>
								<span>Send OpenTelemetry to HUSK instead of {plan.data.other_endpoint}</span>
							</label>
						)}
						{plan.data.short_retention !== null && (
							<label className="flex items-start gap-2">
								<input
									type="checkbox"
									className="mt-1"
									checked={choices.keepTranscripts}
									onChange={(e) => setChoices({ ...choices, keepTranscripts: e.target.checked })}
								/>
								<span>
									Keep transcripts for 10 years (Claude Code deletes them after{" "}
									{plan.data.short_retention} days)
								</span>
							</label>
						)}
						{plan.data.changes.length === 0 ? (
							<p className="text-muted-foreground">
								Claude Code already sends its telemetry and status line to the collector.
								{backup && ` Previous settings: ${backup}`}
							</p>
						) : (
							<>
								<p className="text-muted-foreground">Changes to {plan.data.path}:</p>
								<ul className="list-disc space-y-1 pl-5 font-mono text-xs">
									{plan.data.changes.map((c) => (
										<li key={c}>{c}</li>
									))}
								</ul>
								<Button size="sm" onClick={() => apply.mutate()} disabled={apply.isPending}>
									Apply
								</Button>
							</>
						)}
					</>
				)}
				{apply.isError && <p className="text-destructive-foreground">{errorText(apply.error)}</p>}
			</CardContent>
		</Card>
	);
}

export function CollectorPage() {
	const status = useQuery({ queryKey: STATUS_KEY, queryFn: backend.collectorStatus });
	return (
		<>
			<h2 className="mb-6 text-2xl font-semibold">Collector</h2>
			{status.isLoading ? (
				<p className="text-sm text-muted-foreground">Checking the collector...</p>
			) : status.error || !status.data ? (
				<p className="text-sm text-destructive-foreground">{errorText(status.error)}</p>
			) : (
				<div className="grid max-w-4xl gap-4 md:grid-cols-2">
					<ServiceCard status={status.data} />
					<ToolsCard status={status.data} />
					{status.data.installed && <ClaudeCodeCard />}
				</div>
			)}
		</>
	);
}
