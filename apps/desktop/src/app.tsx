import { configureApi } from "@husk/ui/api";
import { RouteErrorBoundary } from "@husk/ui/components/error-boundary";
import { DesignProvider } from "@husk/ui/lib/design";
import { pageWidth } from "@husk/ui/lib/layout";
import { cn } from "@husk/ui/lib/utils";
import { DashboardPage } from "@husk/ui/pages/dashboard";
import { NowPage } from "@husk/ui/pages/now";
import { SkillsPage } from "@husk/ui/pages/skills";
import { SourcesPage } from "@husk/ui/pages/sources";
import { TraceDetailPage } from "@husk/ui/pages/trace-detail";
import { TracingPage } from "@husk/ui/pages/tracing";
import { UsagePage } from "@husk/ui/pages/usage";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import {
	Activity,
	DatabaseZap,
	Gauge,
	GraduationCap,
	LayoutDashboard,
	LogOut,
	Radar,
	Radio,
} from "lucide-react";
import type { ReactNode } from "react";
import { HashRouter, NavLink, Navigate, Route, Routes, useLocation } from "react-router";
import { type Settings, backend, backendFetch } from "./backend";
import { CollectorPage } from "./collector-page";
import { SetupScreen } from "./setup";

configureApi({ fetch: backendFetch });

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1 } } });

const NAV = [
	{ to: "/collector", label: "Collector", icon: Radio },
	{ to: "/now", label: "Now", icon: Radar },
	{ to: "/tracing", label: "Sessions", icon: Activity },
	{ to: "/usage", label: "Usage", icon: Gauge },
	{ to: "/skills", label: "Skills", icon: GraduationCap },
	{ to: "/dashboard", label: "Stats", icon: LayoutDashboard },
	{ to: "/sources", label: "Sources", icon: DatabaseZap },
];

function Layout({
	settings,
	onDisconnect,
	children,
}: { settings: Settings; onDisconnect: () => void; children: ReactNode }) {
	const width = pageWidth(useLocation().pathname);
	return (
		<div className="flex h-screen bg-background text-foreground">
			<nav
				aria-label="Main"
				className="flex w-[68px] shrink-0 flex-col items-stretch gap-0.5 border-r border-sidebar-border bg-sidebar p-1.5 text-sidebar-foreground"
			>
				<span className="mb-3 mt-1 text-center text-xs font-bold tracking-wider text-sidebar-primary">
					HUSK
				</span>
				{NAV.map(({ to, label, icon: Icon }) => (
					<NavLink
						key={to}
						to={to}
						title={label}
						className={({ isActive }) =>
							cn(
								"flex flex-col items-center gap-0.5 rounded-md px-1 py-1.5 transition-colors hover:bg-sidebar-accent/50",
								isActive && "bg-sidebar-accent text-sidebar-accent-foreground",
							)
						}
					>
						{({ isActive }) => (
							<>
								<Icon className={cn("h-4 w-4 shrink-0", isActive && "text-sidebar-primary")} />
								<span className="w-full truncate text-center text-[10px] leading-tight">
									{label}
								</span>
							</>
						)}
					</NavLink>
				))}
				<button
					type="button"
					onClick={onDisconnect}
					title={`Disconnect from ${settings.url ?? "server"}`}
					className="mt-auto flex flex-col items-center gap-0.5 rounded-md px-1 py-1.5 text-muted-foreground transition-colors hover:bg-sidebar-accent/50 hover:text-foreground"
				>
					<LogOut className="h-4 w-4" />
					<span className="text-[10px] leading-tight">Disconnect</span>
				</button>
			</nav>
			<main
				className={cn(
					"min-w-0 flex-1",
					width === "bleed" ? "overflow-hidden" : "overflow-y-auto p-6",
				)}
			>
				{width === "bleed" ? (
					children
				) : (
					<div className={cn("mx-auto", width === "wide" ? "max-w-[1600px]" : "max-w-6xl")}>
						{children}
					</div>
				)}
			</main>
		</div>
	);
}

function Connected({
	settings,
	onChange,
}: { settings: Settings; onChange: (s: Settings) => void }) {
	async function disconnect() {
		queryClient.clear();
		onChange(await backend.disconnect());
	}
	return (
		<HashRouter>
			<Layout settings={settings} onDisconnect={disconnect}>
				<RouteErrorBoundary>
					<Routes>
						<Route path="/collector" element={<CollectorPage />} />
						<Route path="/dashboard" element={<DashboardPage />} />
						<Route path="/now" element={<NowPage />} />
						<Route path="/usage" element={<UsagePage />} />
						<Route path="/skills" element={<SkillsPage />} />
						<Route path="/tracing" element={<TracingPage />} />
						<Route path="/tracing/:traceId" element={<TraceDetailPage />} />
						<Route path="/sources" element={<SourcesPage />} />
						<Route path="*" element={<Navigate to="/collector" replace />} />
					</Routes>
				</RouteErrorBoundary>
			</Layout>
		</HashRouter>
	);
}

function Root() {
	const settings = useQuery({ queryKey: ["desktop", "settings"], queryFn: backend.settings });
	const set = (s: Settings) => queryClient.setQueryData(["desktop", "settings"], s);

	if (settings.isLoading) return null;
	if (settings.error || !settings.data) {
		return (
			<p className="p-6 text-sm text-destructive-foreground">Could not read the app settings.</p>
		);
	}
	if (!settings.data.configured) return <SetupScreen onConnected={set} />;
	return <Connected settings={settings.data} onChange={set} />;
}

export function App() {
	return (
		<QueryClientProvider client={queryClient}>
			<DesignProvider>
				<Root />
			</DesignProvider>
		</QueryClientProvider>
	);
}
