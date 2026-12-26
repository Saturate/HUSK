import { AuthProvider } from "@/auth-context";
import { AppLayout } from "@/components/layout";
import { ProtectedRoute } from "@/components/protected-route";
import { InvitePage } from "@/pages/invite";
import { KeysPage } from "@/pages/keys";
import { KnowledgePage } from "@/pages/knowledge";
import { LoginPage } from "@/pages/login";
import { ServerSettingsPage } from "@/pages/server-settings";
import { SettingsPage } from "@/pages/settings";
import { SetupPage } from "@/pages/setup";
import { WebSourcesPage } from "@/pages/sources";
import { WebTracingPage } from "@/pages/tracing";
import { UsersPage } from "@/pages/users";
import { AuthError, SetupRequiredError } from "@husk/ui/api";
import { RouteErrorBoundary } from "@husk/ui/components/error-boundary";
import { DesignProvider } from "@husk/ui/lib/design";
import { DashboardPage } from "@husk/ui/pages/dashboard";
import { GraphPage } from "@husk/ui/pages/graph";
import { MemoriesPage } from "@husk/ui/pages/memories";
import { ModelsPage } from "@husk/ui/pages/models";
import { NowPage } from "@husk/ui/pages/now";
import { ProjectsPage } from "@husk/ui/pages/projects";
import { SecretsPage } from "@husk/ui/pages/secrets";
import { SkillsPage } from "@husk/ui/pages/skills";
import { TimelinePage } from "@husk/ui/pages/timeline";
import { TraceDetailPage } from "@husk/ui/pages/trace-detail";
import { UsagePage } from "@husk/ui/pages/usage";
import { WorkspacesPage } from "@husk/ui/pages/workspaces";
import { ThemeProvider } from "@husk/ui/theme-context";
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Navigate, Outlet, Route, Routes } from "react-router";

function handleGlobalError(error: Error) {
	if (error instanceof AuthError) {
		window.location.href = "/login";
	} else if (error instanceof SetupRequiredError) {
		window.location.href = "/setup";
	}
}

const queryClient = new QueryClient({
	queryCache: new QueryCache({ onError: handleGlobalError }),
	mutationCache: new MutationCache({ onError: handleGlobalError }),
	defaultOptions: {
		queries: {
			retry: false,
			staleTime: 30_000,
			refetchInterval: 60_000,
		},
	},
});

export function App() {
	return (
		<QueryClientProvider client={queryClient}>
			<ThemeProvider>
				<DesignProvider>
					<BrowserRouter>
						<AuthProvider>
							<Routes>
								<Route path="/setup" element={<SetupPage />} />
								<Route path="/login" element={<LoginPage />} />
								<Route path="/invite/:token" element={<InvitePage />} />
								<Route element={<ProtectedRoute />}>
									{/* Knowledge renders its own full-screen layout */}
									<Route path="/knowledge" element={<KnowledgePage />} />
									<Route
										element={
											<AppLayout>
												<RouteErrorBoundary>
													<Outlet />
												</RouteErrorBoundary>
											</AppLayout>
										}
									>
										<Route path="/dashboard" element={<DashboardPage />} />
										<Route path="/now" element={<NowPage />} />
										<Route path="/sessions" element={<Navigate to="/tracing" replace />} />
										<Route path="/stats" element={<Navigate to="/dashboard" replace />} />
										<Route path="/usage" element={<UsagePage />} />
										<Route path="/skills" element={<SkillsPage />} />
										<Route path="/tracing" element={<WebTracingPage />} />
										<Route path="/tracing/:traceId" element={<TraceDetailPage />} />
										<Route path="/sources" element={<WebSourcesPage />} />
										<Route path="/projects" element={<ProjectsPage />} />
										<Route path="/models" element={<ModelsPage />} />
										<Route path="/secrets" element={<SecretsPage />} />
										<Route path="/keys" element={<KeysPage />} />
										<Route path="/memories" element={<MemoriesPage />} />
										<Route path="/graph" element={<GraphPage />} />
										<Route path="/timeline" element={<TimelinePage />} />
										<Route path="/workspaces" element={<WorkspacesPage />} />
										<Route path="/users" element={<UsersPage />} />
										<Route path="/settings" element={<SettingsPage />} />
										<Route path="/admin-settings" element={<ServerSettingsPage />} />
									</Route>
								</Route>
								<Route path="*" element={<Navigate to="/dashboard" replace />} />
							</Routes>
						</AuthProvider>
					</BrowserRouter>
				</DesignProvider>
			</ThemeProvider>
		</QueryClientProvider>
	);
}
