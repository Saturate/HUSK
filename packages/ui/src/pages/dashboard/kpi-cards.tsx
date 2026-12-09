import type { DailyBreakdownRow } from "@husk/contracts";
import { StatCard } from "../../components/stat-card";
import { formatCost, formatTokens } from "../../lib/format";
import { change, splitPeriods, totals } from "../../lib/stats";
import { STATUS } from "../../lib/viz/palette";

function Delta({ value, days }: { value: number | null; days: number }) {
	if (value === null) return <span>no data for the {days} days before</span>;
	const pct = Math.round(value * 100);
	return (
		<span className="tabular-nums">
			<span
				className="font-medium"
				style={{ color: pct > 0 ? STATUS.serious : pct < 0 ? STATUS.good : undefined }}
			>
				{pct > 0 ? "+" : ""}
				{pct}%
			</span>{" "}
			vs the {days} days before
		</span>
	);
}

export function KpiCards({
	rows,
	start,
	days,
}: { rows: DailyBreakdownRow[]; start: string; days: number }) {
	const { current, previous } = splitPeriods(rows, start);
	const now = totals(current);
	const before = totals(previous);
	return (
		<div className="mb-6 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
			<StatCard
				label="Cost"
				value={formatCost(now.cost)}
				subtitle={<Delta value={change(now.cost, before.cost)} days={days} />}
			/>
			<StatCard
				label="Sessions"
				value={String(now.sessions)}
				subtitle={<Delta value={change(now.sessions, before.sessions)} days={days} />}
			/>
			<StatCard
				label="Tokens in / out"
				value={`${formatTokens(now.input)} / ${formatTokens(now.output)}`}
				subtitle="New input and generated output, without cache"
			/>
			<StatCard
				label="Cache read / write"
				value={`${formatTokens(now.cacheRead)} / ${formatTokens(now.cacheWrite)}`}
				subtitle={`${Math.round(now.cacheHitRate * 100)}% of prompt tokens served from cache`}
			/>
		</div>
	);
}
