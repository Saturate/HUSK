import { useQuery } from "@tanstack/react-query";
import { api } from "../../api";
import { SectionHeader } from "../../components/page-header";
import { formatCost, formatTokens } from "../../lib/format";
import { shares } from "../../lib/stats";
import { slotColor, useColorMode } from "../../lib/viz/palette";
import { ShareRows } from "./share-rows";

export function ModelsSection({ from }: { from: string }) {
	const mode = useColorMode();
	const { data, isLoading, isLoadingError } = useQuery({
		queryKey: ["telemetry", "models", from],
		queryFn: () => api.getTelemetryModels(from),
	});
	return (
		<div className="min-w-0">
			<SectionHeader title="Model share of cost" />
			{isLoading ? (
				<p className="text-sm text-muted-foreground">Loading...</p>
			) : isLoadingError ? (
				<p className="text-sm text-destructive">Could not load model share.</p>
			) : (
				<ShareRows
					rows={shares(data ?? [], (m) => m.total_cost_usd).map(({ item: m, value, share }) => ({
						key: m.model,
						label: <span className="font-mono text-xs">{m.model.replace(/^claude-/, "")}</span>,
						value,
						share,
						detail: `${m.session_count} sessions · ${formatTokens(m.total_input_tokens)} in / ${formatTokens(m.total_output_tokens)} out`,
					}))}
					format={formatCost}
					color={slotColor(7, mode)}
					empty="No model data in this range."
				/>
			)}
		</div>
	);
}
