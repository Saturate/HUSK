import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { type ModelDetail, api } from "../api";
import { EmptyState } from "../components/empty-state";
import { PageHeader, SectionHeader } from "../components/page-header";
import { Button } from "../components/ui/button";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "../components/ui/table";
import { formatCost, formatTokens } from "../lib/format";
import { type ColorMode, MAX_SERIES, slotColor, useColorMode } from "../lib/viz/palette";

const OTHER_COLOR = "#8a8a86";

interface ModelFamily {
	family: string;
	color: string;
	combined: ModelDetail;
	variants: ModelDetail[];
}

function getFamily(model: string): string {
	return model
		.replace("claude-", "")
		.replace(/\[1m\]$/, "")
		.replace(/-\d{8}$/, "");
}

function groupIntoFamilies(models: ModelDetail[], mode: ColorMode): ModelFamily[] {
	const map = new Map<string, ModelDetail[]>();
	for (const m of models) {
		const fam = getFamily(m.model);
		const list = map.get(fam) ?? [];
		list.push(m);
		map.set(fam, list);
	}

	const families: ModelFamily[] = [];
	for (const [family, variants] of map) {
		const combined: ModelDetail = {
			model: family,
			session_count: variants.reduce((s, v) => s + v.session_count, 0),
			total_turns: variants.reduce((s, v) => s + v.total_turns, 0),
			total_input_tokens: variants.reduce((s, v) => s + v.total_input_tokens, 0),
			total_output_tokens: variants.reduce((s, v) => s + v.total_output_tokens, 0),
			total_cache_read_tokens: variants.reduce((s, v) => s + v.total_cache_read_tokens, 0),
			total_cache_create_tokens: variants.reduce((s, v) => s + v.total_cache_create_tokens, 0),
			total_cost_usd: variants.reduce((s, v) => s + v.total_cost_usd, 0),
			avg_output_per_turn: 0,
			avg_input_per_turn: 0,
			avg_cost_per_turn: 0,
			cache_hit_rate: 0,
		};
		if (combined.total_turns > 0) {
			combined.avg_output_per_turn = Math.round(
				combined.total_output_tokens / combined.total_turns,
			);
			combined.avg_input_per_turn = Math.round(combined.total_input_tokens / combined.total_turns);
			combined.avg_cost_per_turn = combined.total_cost_usd / combined.total_turns;
		}
		const totalCacheBase =
			combined.total_cache_read_tokens +
			combined.total_cache_create_tokens +
			combined.total_input_tokens;
		combined.cache_hit_rate =
			totalCacheBase > 0 ? combined.total_cache_read_tokens / totalCacheBase : 0;

		families.push({
			family,
			color: OTHER_COLOR,
			combined,
			variants: variants.sort((a, b) => b.total_turns - a.total_turns),
		});
	}

	families.sort((a, b) => b.combined.total_cost_usd - a.combined.total_cost_usd);
	return families.map((f, i) => ({
		...f,
		color: i < MAX_SERIES ? slotColor(i + 1, mode) : OTHER_COLOR,
	}));
}

function ComparisonChart({
	title,
	families,
	getValue,
	formatFn,
	showVariants,
}: {
	title: string;
	families: ModelFamily[];
	getValue: (m: ModelDetail) => number;
	formatFn: (n: number) => string;
	showVariants: boolean;
}) {
	const max = Math.max(...families.map((f) => getValue(f.combined)));
	if (max === 0) return null;

	return (
		<div className="mb-6 last:mb-0">
			<h3 className="mb-2 text-xs font-medium text-muted-foreground">{title}</h3>
			<div className="space-y-1">
				{families.map((f) => {
					const val = getValue(f.combined);
					const pct = (val / max) * 100;
					return (
						<div key={f.family}>
							{/* Family bar */}
							<div className="flex items-center gap-3">
								<div
									className="w-28 shrink-0 truncate text-right font-mono text-xs"
									title={f.family}
								>
									{f.family}
								</div>
								<div className="flex flex-1 items-center gap-3">
									<div className="h-4 flex-1 overflow-hidden rounded-sm bg-muted">
										<div
											className="h-full rounded-sm"
											style={{
												width: `${pct}%`,
												minWidth: pct > 0 ? "2px" : "0",
												background: f.color,
											}}
										/>
									</div>
									<span className="w-16 shrink-0 text-right text-xs font-medium tabular-nums">
										{formatFn(val)}
									</span>
								</div>
							</div>
							{/* Variant sub-bars */}
							{showVariants &&
								f.variants.length > 1 &&
								f.variants.map((v) => {
									const vval = getValue(v);
									const vpct = (vval / max) * 100;
									const label = v.model.replace("claude-", "");
									return (
										<div key={v.model} className="flex items-center gap-3 ml-4">
											<div
												className="w-24 shrink-0 truncate text-right font-mono text-[11px] text-muted-foreground"
												title={v.model}
											>
												{label}
											</div>
											<div className="flex flex-1 items-center gap-3">
												<div className="h-2.5 flex-1 overflow-hidden rounded-sm bg-muted">
													<div
														className="h-full rounded-sm opacity-60"
														style={{
															width: `${vpct}%`,
															minWidth: vpct > 0 ? "2px" : "0",
															background: f.color,
														}}
													/>
												</div>
												<span className="w-16 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
													{formatFn(vval)}
												</span>
											</div>
										</div>
									);
								})}
						</div>
					);
				})}
			</div>
		</div>
	);
}

export function ModelsPage() {
	const modelsQuery = useQuery({
		queryKey: ["telemetry", "models", "detail"],
		queryFn: () => api.getModelDetails(),
	});

	const mode = useColorMode();
	const [showVariants, setShowVariants] = useState(false);
	const allModels = modelsQuery.data ?? [];
	const meaningful = allModels.filter((m) => m.total_turns >= 100);
	const families = groupIntoFamilies(meaningful, mode);

	return (
		<>
			<PageHeader
				title="Models"
				description="Model families with 100 or more turns, compared per turn. Variants such as [1m] show as sub-bars."
				actions={
					!modelsQuery.isLoading &&
					families.length > 0 && (
						<Button variant="outline" size="sm" onClick={() => setShowVariants(!showVariants)}>
							{showVariants ? "Hide variants" : "Show variants"}
						</Button>
					)
				}
			/>

			{modelsQuery.isLoading ? (
				<p className="text-sm text-muted-foreground">Loading...</p>
			) : families.length === 0 ? (
				<EmptyState
					title="No model data yet"
					hint="Models appear once a session has used one for at least 100 turns."
				/>
			) : (
				<>
					<div className="mb-8 rounded-lg border bg-card p-4">
						<ComparisonChart
							title="Output tokens per turn"
							families={families}
							showVariants={showVariants}
							getValue={(m) => m.avg_output_per_turn}
							formatFn={(n) => `${formatTokens(n)} tok`}
						/>
						<ComparisonChart
							title="Cost per turn"
							families={families}
							showVariants={showVariants}
							getValue={(m) => m.avg_cost_per_turn}
							formatFn={formatCost}
						/>
						<ComparisonChart
							title="Cache hit rate"
							families={families}
							showVariants={showVariants}
							getValue={(m) => m.cache_hit_rate * 100}
							formatFn={(n) => `${n.toFixed(1)}%`}
						/>
						<ComparisonChart
							title="Total cost"
							families={families}
							showVariants={showVariants}
							getValue={(m) => m.total_cost_usd}
							formatFn={formatCost}
						/>
					</div>

					<SectionHeader title="All variants" meta={`${allModels.length}`} />
					<ModelTable models={allModels} />
				</>
			)}
		</>
	);
}

function ModelTable({ models }: { models: ModelDetail[] }) {
	return (
		<div className="overflow-x-auto rounded-lg border bg-card">
			<Table>
				<TableHeader>
					<TableRow>
						<TableHead>Model</TableHead>
						<TableHead className="text-right">Sessions</TableHead>
						<TableHead className="text-right">Turns</TableHead>
						<TableHead className="text-right">Avg out/turn</TableHead>
						<TableHead className="text-right">Avg in/turn</TableHead>
						<TableHead className="text-right">Cost/turn</TableHead>
						<TableHead className="text-right">Total cost</TableHead>
						<TableHead className="text-right">Cache hit</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{models.map((m) => (
						<TableRow key={m.model}>
							<TableCell className="font-mono text-xs">{m.model}</TableCell>
							<TableCell className="text-right tabular-nums text-muted-foreground">
								{m.session_count}
							</TableCell>
							<TableCell className="text-right tabular-nums text-muted-foreground">
								{m.total_turns.toLocaleString()}
							</TableCell>
							<TableCell className="text-right font-medium tabular-nums">
								{formatTokens(m.avg_output_per_turn)}
							</TableCell>
							<TableCell className="text-right tabular-nums text-muted-foreground">
								{formatTokens(m.avg_input_per_turn)}
							</TableCell>
							<TableCell className="text-right tabular-nums text-muted-foreground">
								{formatCost(m.avg_cost_per_turn)}
							</TableCell>
							<TableCell className="text-right font-medium tabular-nums">
								{formatCost(m.total_cost_usd)}
							</TableCell>
							<TableCell className="text-right tabular-nums text-muted-foreground">
								{m.cache_hit_rate ? `${(m.cache_hit_rate * 100).toFixed(1)}%` : "n/a"}
							</TableCell>
						</TableRow>
					))}
				</TableBody>
			</Table>
		</div>
	);
}
