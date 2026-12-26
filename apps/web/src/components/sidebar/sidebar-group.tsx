import { cn } from "@husk/ui/lib/utils";
import type { ReactNode } from "react";
import { useSidebar } from "./sidebar-context";

interface SidebarGroupProps {
	label: string;
	children: ReactNode;
	className?: string;
}

export function SidebarGroup({ label, children, className }: SidebarGroupProps) {
	const { compact } = useSidebar();
	if (compact) {
		return (
			<section
				className={cn(
					"mx-1.5 space-y-0.5 border-t border-sidebar-border pt-1 first:border-t-0 first:pt-0",
					className,
				)}
				aria-label={label}
			>
				{children}
			</section>
		);
	}
	return (
		<div className={className}>
			<div className="px-4 pb-1 pt-2.5 text-[11px] font-medium uppercase tracking-wider text-sidebar-foreground/50">
				{label}
			</div>
			<div className="space-y-px px-2">{children}</div>
		</div>
	);
}
