import type { ReactNode } from "react";

export interface ShareRow {
	key: string;
	label: ReactNode;
	value: number;
	share: number;
	detail?: ReactNode;
}

/** A ranked list with an inline bar per row: easier to compare than a pie and keeps exact values. */
export function ShareRows({
	rows,
	format,
	color,
	empty,
}: {
	rows: ShareRow[];
	format: (v: number) => string;
	color: string;
	empty: string;
}) {
	if (rows.length === 0) return <p className="text-sm text-muted-foreground">{empty}</p>;
	const max = Math.max(...rows.map((r) => r.share), 0);
	return (
		<ul className="divide-y rounded-lg border bg-card">
			{rows.map((r) => (
				<li
					key={r.key}
					className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 px-3 py-1.5 transition-colors hover:bg-muted/50 sm:grid-cols-[minmax(0,13rem)_minmax(0,1fr)_auto]"
				>
					<div className="min-w-0 truncate text-sm">{r.label}</div>
					<div className="order-last col-span-2 flex items-center gap-2 sm:order-none sm:col-span-1">
						<div className="h-1.5 flex-1 rounded-full bg-muted">
							<div
								className="h-1.5 rounded-full"
								style={{ width: `${max > 0 ? (r.share / max) * 100 : 0}%`, background: color }}
							/>
						</div>
						<span className="w-9 text-right text-xs tabular-nums text-muted-foreground">
							{Math.round(r.share * 100)}%
						</span>
					</div>
					<div className="text-right text-sm font-medium tabular-nums">
						{format(r.value)}
						{r.detail && (
							<div className="text-xs font-normal text-muted-foreground">{r.detail}</div>
						)}
					</div>
				</li>
			))}
		</ul>
	);
}
