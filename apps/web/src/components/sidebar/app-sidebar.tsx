import { useAuth } from "@/auth-context";
import { randomBackronym } from "@/husk";
import { cn } from "@husk/ui/lib/utils";
import {
	Activity,
	Blocks,
	Brain,
	Clock,
	Cpu,
	DatabaseZap,
	FolderOpen,
	Gauge,
	GitGraph,
	GraduationCap,
	KeyRound,
	LayoutDashboard,
	LogOut,
	PanelLeftClose,
	PanelLeftOpen,
	Radar,
	ServerCog,
	Settings2,
	ShieldAlert,
	Users,
} from "lucide-react";
import { useMemo } from "react";
import { useSidebar } from "./sidebar-context";
import { SidebarGroup } from "./sidebar-group";
import { SidebarItem } from "./sidebar-item";

function BrandMark() {
	return (
		<span
			aria-hidden
			className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] bg-sidebar-primary text-[11px] font-bold leading-none text-sidebar-primary-foreground"
		>
			H
		</span>
	);
}

export function AppSidebar() {
	const { isAdmin, username, logout } = useAuth();
	const { isOpen, isMobile, compact, toggle, close } = useSidebar();
	const acronym = useMemo(() => randomBackronym(), []);

	return (
		<aside
			className={cn(
				"flex h-full shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground",
				compact ? "w-[72px]" : "w-56",
				isMobile && "fixed inset-y-0 left-0 z-40 shadow-xl transition-transform duration-200",
				isMobile && !isOpen && "-translate-x-full",
				isMobile && isOpen && "translate-x-0",
			)}
		>
			<div
				className={cn(
					"flex h-12 shrink-0 items-center",
					compact ? "flex-col justify-center gap-1 px-1" : "justify-between gap-2 pl-3.5 pr-2",
				)}
			>
				<span
					className="flex items-center gap-2 text-[13px] font-semibold tracking-tight text-foreground"
					title={acronym}
				>
					<BrandMark />
					{!compact && <span>HUSK</span>}
				</span>
				{!isMobile && (
					<button
						type="button"
						onClick={toggle}
						aria-label={compact ? "Expand sidebar" : "Collapse sidebar"}
						title={compact ? "Expand sidebar" : "Collapse sidebar"}
						className="rounded-md p-1 text-sidebar-foreground/60 transition-colors hover:bg-sidebar-accent/60 hover:text-sidebar-foreground"
					>
						{compact ? (
							<PanelLeftOpen className="h-3.5 w-3.5" />
						) : (
							<PanelLeftClose className="h-4 w-4" />
						)}
					</button>
				)}
			</div>

			{/* biome-ignore lint/a11y/useKeyWithClickEvents: mobile sidebar close on nav click */}
			<nav
				className={cn("flex-1 overflow-y-auto", compact ? "space-y-1 py-1" : "space-y-3 py-1")}
				onClick={isMobile ? close : undefined}
			>
				<SidebarGroup label="Agents">
					<SidebarItem icon={Radar} to="/now" label="Now" />
					<SidebarItem icon={Activity} to="/tracing" label="Sessions" />
					<SidebarItem icon={Gauge} to="/usage" label="Usage" />
					<SidebarItem icon={LayoutDashboard} to="/dashboard" label="Stats" />
				</SidebarGroup>

				<SidebarGroup label="Work">
					<SidebarItem icon={FolderOpen} to="/projects" label="Projects" />
					<SidebarItem icon={Blocks} to="/workspaces" label="Workspaces" railLabel="Spaces" />
					<SidebarItem icon={Cpu} to="/models" label="Models" />
					<SidebarItem icon={GraduationCap} to="/skills" label="Skills" />
					<SidebarItem icon={DatabaseZap} to="/sources" label="Sources" />
					{isAdmin && <SidebarItem icon={ShieldAlert} to="/secrets" label="Secrets" />}
				</SidebarGroup>

				<SidebarGroup label="Memory">
					<SidebarItem icon={Brain} to="/knowledge" label="Knowledge" />
					<SidebarItem icon={GitGraph} to="/graph" label="Graph" />
					<SidebarItem icon={Clock} to="/timeline" label="Timeline" />
				</SidebarGroup>

				<SidebarGroup label="Settings">
					<SidebarItem icon={Settings2} to="/settings" label="Settings" />
					<SidebarItem icon={KeyRound} to="/keys" label="API keys" />
				</SidebarGroup>

				{isAdmin && (
					<SidebarGroup label="Admin">
						<SidebarItem icon={Users} to="/users" label="Users" />
						<SidebarItem
							icon={ServerCog}
							to="/admin-settings"
							label="Server settings"
							railLabel="Server"
						/>
					</SidebarGroup>
				)}
			</nav>

			<div
				className={cn(
					"shrink-0 border-t border-sidebar-border",
					compact ? "px-1 py-2" : "px-2.5 py-2",
				)}
			>
				<div className={cn("flex items-center gap-2", compact && "flex-col")}>
					<div className="flex h-6 w-6 items-center justify-center rounded-full bg-sidebar-accent text-[11px] font-semibold text-sidebar-accent-foreground">
						{username?.charAt(0).toUpperCase() ?? "?"}
					</div>
					{!compact && <span className="flex-1 truncate text-sm">{username}</span>}
					<button
						type="button"
						onClick={logout}
						className="rounded-md p-1 text-sidebar-foreground/60 transition-colors hover:bg-sidebar-accent/60 hover:text-sidebar-foreground"
						title="Log out"
						aria-label="Log out"
					>
						<LogOut className="h-4 w-4" />
					</button>
				</div>
			</div>
		</aside>
	);
}
