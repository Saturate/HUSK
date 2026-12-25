import { cn } from "@husk/ui/lib/utils";
import type { LucideIcon } from "lucide-react";
import { Link, useLocation } from "react-router";
import { useSidebar } from "./sidebar-context";

interface SidebarItemProps {
	icon: LucideIcon;
	to: string;
	label: string;
	railLabel?: string;
	disabled?: boolean;
}

export function SidebarItem({
	icon: Icon,
	to,
	label,
	railLabel = label,
	disabled,
}: SidebarItemProps) {
	const { pathname } = useLocation();
	const isActive = pathname === to || pathname.startsWith(`${to}/`);
	const { compact } = useSidebar();

	if (disabled) {
		return (
			<div className="flex cursor-default items-center gap-2.5 rounded-md px-2 py-1.5 text-sm opacity-40">
				<Icon className="h-4 w-4 shrink-0" />
				<span>{label}</span>
				<span className="ml-auto rounded bg-sidebar-accent/50 px-1.5 py-0.5 text-[10px] leading-none">
					soon
				</span>
			</div>
		);
	}

	if (compact) {
		return (
			<Link
				to={to}
				title={label}
				aria-label={label}
				aria-current={isActive ? "page" : undefined}
				className={cn(
					"flex flex-col items-center gap-0.5 rounded-md px-0.5 py-1.5 transition-colors",
					"hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground",
					isActive && "bg-sidebar-accent text-sidebar-accent-foreground",
				)}
			>
				<Icon className={cn("h-4 w-4 shrink-0", isActive && "text-sidebar-primary")} />
				<span className="w-full truncate text-center text-[10px] leading-tight">{railLabel}</span>
			</Link>
		);
	}

	return (
		<Link
			to={to}
			aria-current={isActive ? "page" : undefined}
			className={cn(
				"flex h-7 items-center gap-2.5 rounded-md px-2 text-sm transition-colors",
				"hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground",
				isActive && "bg-sidebar-accent font-medium text-sidebar-accent-foreground",
			)}
		>
			<Icon
				className={cn(
					"h-4 w-4 shrink-0 text-sidebar-foreground/70",
					isActive && "text-sidebar-accent-foreground",
				)}
			/>
			<span>{label}</span>
		</Link>
	);
}
