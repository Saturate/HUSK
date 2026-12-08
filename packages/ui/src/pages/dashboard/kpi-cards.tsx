import type { DailyBreakdownRow } from "@husk/contracts";
import { formatCost, formatTokens } from "../../lib/format";
import { change, splitPeriods, totals } from "../../lib/stats";

function Delta({ value, days }: { value: number | null; days: number }) {
	if (value === null) return <span>no data for the {days} days before</span>;
	const pct = Math.round(value * 100);
	return (
		<span className="tabular-nums">
			{pct > 0 ? "+" : ""}
			{pct}% vs the {days} days before
		</span>
	);
}

function Card({ label, value, sub }: { label: string; value: string; sub: React.ReactNode }) {
	return (
		<div className="rounded-lg border p-4">
			<div className="text-xs uppercase tracking-wide text-muted-foreground">{label}</div>
			<div className="mt-1 text-2xl font-semibold tabular-nums">{value}</div>
			<div className="mt-1 text-xs text-muted-foreground">{sub}</div>
		</div>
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
		<div className="mb-8 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
			<Card
				label="Cost"
				value={formatCost(now.cost)}
				sub={<Delta value={change(now.cost, before.cost)} days={days} />}
			/>
			<Card
				label="Sessions"
				value={String(now.sessions)}
				sub={<Delta value={change(now.sessions, before.sessions)} days={days} />}
			/>
			<Card
				label="Tokens in / out"
				value={`${formatTokens(now.input)} / ${formatTokens(now.output)}`}
				sub="new input and generated output, without cache"
			/>
			<Card
				label="Cache read / write"
				value={`${formatTokens(now.cacheRead)} / ${formatTokens(now.cacheWrite)}`}
				sub={`${Math.round(now.cacheHitRate * 100)}% of prompt tokens served from cache`}
			/>
		</div>
	);
}
