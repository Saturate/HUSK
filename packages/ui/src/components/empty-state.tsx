import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../lib/utils";

/** What a list shows when it has nothing to list: one line on what is missing, one on how to fill it. */
export function EmptyState({
	icon: Icon,
	title,
	hint,
	action,
	className,
}: {
	icon?: LucideIcon;
	title: ReactNode;
	hint?: ReactNode;
	action?: ReactNode;
	className?: string;
}) {
	return (
		<div
			className={cn(
				"flex flex-col items-center justify-center rounded-lg border border-dashed px-6 py-12 text-center",
				className,
			)}
		>
			{Icon && <Icon aria-hidden className="mb-3 h-5 w-5 text-muted-foreground/70" />}
			<p className="text-sm font-medium">{title}</p>
			{hint && <p className="mt-1 max-w-md text-xs leading-5 text-muted-foreground">{hint}</p>}
			{action && <div className="mt-4">{action}</div>}
		</div>
	);
}
