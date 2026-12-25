import type { DelegatedRun, SessionOrigin } from "@husk/contracts";
import { CornerLeftUp } from "lucide-react";
import { Link } from "react-router";

export function StartedBy({ origin }: { origin: SessionOrigin }) {
	return (
		<Link
			to={`/tracing/${origin.trace_id}`}
			className="inline-flex items-center gap-1 font-medium text-foreground hover:underline"
		>
			<CornerLeftUp aria-hidden className="h-3 w-3" />
			Started by {origin.title ?? "an untitled session"}
		</Link>
	);
}

export function CodexRuns({ runs }: { runs: DelegatedRun[] }) {
	if (runs.length === 0) return null;
	return (
		<details className="mt-2 rounded-lg border bg-card px-4 py-2 text-xs" open={runs.length <= 3}>
			<summary className="cursor-pointer font-medium">
				{runs.length === 1 ? "1 Codex run" : `${runs.length} Codex runs`} started from here
			</summary>
			<ul className="mt-2 space-y-1">
				{runs.map((run) => (
					<li key={run.trace_id} className="flex items-baseline justify-between gap-4">
						<Link to={`/tracing/${run.trace_id}`} className="min-w-0 truncate hover:underline">
							{run.title ?? "Untitled run"}
						</Link>
						<span className="shrink-0 tabular-nums text-muted-foreground">
							{[
								run.model,
								`${run.total_turns} turns`,
								`${run.total_tool_calls} tools`,
								new Date(run.started_at).toLocaleString(),
							]
								.filter(Boolean)
								.join(" · ")}
						</span>
					</li>
				))}
			</ul>
		</details>
	);
}
