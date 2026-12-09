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
			<div
				className={cn("mx-1.5 space-y-0.5 border-t border-sidebar-border pt-1 first:border-t-0 first:pt-0", className)}
				role="group"
				aria-label={label}
			>
				{children}
			</div>
		);
	}
	return (
		<div className={className}>
			<div className="px-3 py-2 text-[11px] uppercase tracking-wider text-sidebar-foreground/50">
				{label}
			</div>
			<div className="space-y-0.5 px-2">{children}</div>
		</div>
	);
}
