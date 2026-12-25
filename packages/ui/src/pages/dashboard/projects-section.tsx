import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { api } from "../../api";
import { SectionHeader } from "../../components/page-header";
import { formatCost } from "../../lib/format";
import { shares } from "../../lib/stats";
import { relativeTime } from "../../lib/utils";
import { slotColor, useColorMode } from "../../lib/viz/palette";
import { ShareRows } from "./share-rows";

const SHOWN = 12;

export function ProjectsSection({ from }: { from: string }) {
	const mode = useColorMode();
	const { data, isLoading, isLoadingError } = useQuery({
		queryKey: ["telemetry", "projects", from],
		queryFn: () => api.getTelemetryProjects(from),
	});
	const ranked = shares(data ?? [], (p) => p.total_cost_usd);
	return (
		<div className="min-w-0">
			<SectionHeader title="Cost by project" />
			{isLoading ? (
				<p className="text-sm text-muted-foreground">Loading...</p>
			) : isLoadingError ? (
				<p className="text-sm text-destructive">Could not load project costs.</p>
			) : (
				<ShareRows
					rows={ranked.slice(0, SHOWN).map(({ item: p, value, share }) => ({
						key: p.project,
						label: (
							<Link
								to={`/tracing?project=${encodeURIComponent(p.project)}&range=all`}
								className="hover:underline"
							>
								{p.project}
							</Link>
						),
						value,
						share,
						detail: `${p.session_count} sessions · ${relativeTime(p.last_active)}`,
					}))}
					format={formatCost}
					color={slotColor(1, mode)}
					empty="No project data in this range."
				/>
			)}
			{ranked.length > SHOWN && (
				<p className="mt-2 text-xs text-muted-foreground">
					{ranked.length - SHOWN} smaller projects not shown.
				</p>
			)}
		</div>
	);
}
