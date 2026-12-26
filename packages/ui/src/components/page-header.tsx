import type { ReactNode } from "react";
import { cn } from "../lib/utils";

/** Title row at the top of a page: title, optional count or summary beside it, actions on the right. */
export function PageHeader({
	title,
	meta,
	description,
	actions,
	className,
}: {
	title: ReactNode;
	meta?: ReactNode;
	description?: ReactNode;
	actions?: ReactNode;
	className?: string;
}) {
	return (
		<div
			className={cn(
				"mb-5 flex min-h-8 flex-wrap items-center justify-between gap-x-4 gap-y-2",
				className,
			)}
		>
			<div className="min-w-0">
				<h2 className="flex flex-wrap items-baseline gap-x-2 text-lg font-semibold leading-7 tracking-tight">
					{title}
					{meta && (
						<span className="text-sm font-normal tabular-nums text-muted-foreground">{meta}</span>
					)}
				</h2>
				{description && <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>}
			</div>
			{actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
		</div>
	);
}

/** Heading for a block within a page, one step below the page title. */
export function SectionHeader({
	title,
	meta,
	actions,
	id,
	className,
}: {
	title: ReactNode;
	meta?: ReactNode;
	actions?: ReactNode;
	id?: string;
	className?: string;
}) {
	return (
		<div className={cn("mb-3 flex flex-wrap items-center justify-between gap-2", className)}>
			<h3 id={id} className="flex items-baseline gap-x-2 text-sm font-semibold leading-6">
				{title}
				{meta && (
					<span className="text-xs font-normal tabular-nums text-muted-foreground">{meta}</span>
				)}
			</h3>
			{actions}
		</div>
	);
}
