import type { ReactNode } from "react";
import { cn } from "../lib/utils";

/** One number with its label; values are monospaced so a row of cards lines up. */
export function StatCard({
	label,
	value,
	subtitle,
	tone,
	className,
}: {
	label: string;
	value: string;
	subtitle?: ReactNode;
	tone?: string;
	className?: string;
}) {
	return (
		<div className={cn("rounded-lg border bg-card px-4 py-3", className)}>
			<p className="text-xs font-medium text-muted-foreground">{label}</p>
			<p
				className="mt-1 font-mono text-xl font-medium tabular-nums leading-7"
				style={{ color: tone }}
			>
				{value}
			</p>
			{subtitle && <p className="mt-0.5 text-xs text-muted-foreground">{subtitle}</p>}
		</div>
	);
}
