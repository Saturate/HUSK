import { configureApi } from "@husk/ui/api";
import { Button } from "@husk/ui/components/ui/button";
import { DesignProvider } from "@husk/ui/lib/design";
import { pageWidth } from "@husk/ui/lib/layout";
import { cn } from "@husk/ui/lib/utils";
import { DashboardPage } from "@husk/ui/pages/dashboard";
import { NowPage } from "@husk/ui/pages/now";
import { SourcesPage } from "@husk/ui/pages/sources";
import { TraceDetailPage } from "@husk/ui/pages/trace-detail";
import { TracingPage } from "@husk/ui/pages/tracing";
import { UsagePage } from "@husk/ui/pages/usage";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { Activity, DatabaseZap, Gauge, LayoutDashboard, LogOut, Radar, Radio } from "lucide-react";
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
	{ to: "/dashboard", label: "Stats", icon: LayoutDashboard },
	{ to: "/sources", label: "Sources", icon: DatabaseZap },
];

function Layout({
	settings,
	onDisconnect,
	children,
}: { settings: Settings; onDisconnect: () => void; children: ReactNode }) {
	const bleed = pageWidth(useLocation().pathname) === "bleed";
	return (
		<div className="flex h-screen bg-background text-foreground">
			<nav className="flex w-52 shrink-0 flex-col border-r border-border p-3">
				<span className="mb-4 px-2 text-lg font-bold text-primary">HUSK</span>
				{NAV.map(({ to, label, icon: Icon }) => (
					<NavLink
						key={to}
						to={to}
						className={({ isActive }) =>
							cn(
								"flex items-center gap-2 rounded px-2 py-1.5 text-sm",
								isActive
									? "bg-accent text-accent-foreground"
									: "text-muted-foreground hover:text-foreground",
							)
						}
					>
						<Icon className="h-4 w-4" />
						{label}
					</NavLink>
				))}
				<div className="mt-auto space-y-2 px-2">
					<p className="truncate text-xs text-muted-foreground" title={settings.url ?? ""}>
						{settings.url}
					</p>
					<Button variant="outline" size="sm" className="w-full" onClick={onDisconnect}>
						<LogOut className="mr-1 h-4 w-4" />
						Disconnect
					</Button>
				</div>
			</nav>
			<main
				className={cn(
					"min-w-0 flex-1",
					bleed ? "overflow-hidden" : "overflow-y-auto p-6",
				)}
			>
				{children}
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
				<Routes>
					<Route path="/collector" element={<CollectorPage />} />
					<Route path="/dashboard" element={<DashboardPage />} />
					<Route path="/now" element={<NowPage />} />
					<Route path="/usage" element={<UsagePage />} />
					<Route path="/tracing" element={<TracingPage />} />
					<Route path="/tracing/:traceId" element={<TraceDetailPage />} />
					<Route path="/sources" element={<SourcesPage />} />
					<Route path="*" element={<Navigate to="/collector" replace />} />
				</Routes>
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
