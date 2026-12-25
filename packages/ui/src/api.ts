import type {
	AgentCount,
	BreakdownDimension,
	DailyBreakdownRow,
	KeyScope,
	LiveSession,
	RateLimit,
	SessionDetail,
	SessionRow,
	SkillReport,
	SourceSummary,
	SpanRow,
	TraceDetail,
	TraceRow,
} from "@husk/contracts";

export type { AgentCount, KeyScope, RateLimit, SourceSummary, SpanRow, TraceDetail, TraceRow };

export class ApiError extends Error {
	constructor(
		public status: number,
		message: string,
	) {
		super(message);
	}
}

export class AuthError extends ApiError {
	constructor(message = "Authorization required.") {
		super(401, message);
	}
}

export class SetupRequiredError extends ApiError {
	constructor() {
		super(503, "Server not configured.");
	}
}

function textField(body: unknown, name: string): string | null {
	if (typeof body !== "object" || body === null) return null;
	const value: unknown = Reflect.get(body, name);
	return typeof value === "string" ? value : null;
}

type FetchImpl = (path: string, init: RequestInit) => Promise<Response>;

let fetchImpl: FetchImpl = (path, init) => fetch(path, init);

/**
 * Replace how API requests are sent. The desktop app routes them through its
 * Rust side, which adds the API key and talks to the configured server, so
 * the key never reaches the web view. The web app keeps the default
 * same-origin fetch with its session cookie.
 */
export function configureApi(opts: { fetch: FetchImpl }): void {
	fetchImpl = opts.fetch;
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
	const res = await fetchImpl(path, {
		credentials: "same-origin",
		...options,
		headers: {
			"Content-Type": "application/json",
			...options.headers,
		},
	});

	if (res.status === 401) throw new AuthError();
	if (res.status === 503) {
		const body: unknown = await res.json().catch(() => null);
		if (textField(body, "code") === "setup_required") throw new SetupRequiredError();
		throw new ApiError(503, textField(body, "error") ?? "The server is busy. Try again shortly.");
	}

	const data = await res.json();

	if (!res.ok) {
		throw new ApiError(res.status, data.error ?? "Something went wrong.");
	}

	return data as T;
}

export interface SetupResponse {
	id: string;
	username: string;
}

export type UserRole = "admin" | "user";

export interface LoginResponse {
	username: string;
	role: UserRole;
}

export interface User {
	id: string;
	username: string;
	role: UserRole;
	oauth_provider: string | null;
	avatar_url: string | null;
	created_at: string;
	key_count: number;
}

export interface AuthProviders {
	github: boolean;
}

export interface Invite {
	id: string;
	email: string;
	role: UserRole;
	created_at: string;
	expires_at: string;
	used_at: string | null;
}

export interface CreateInviteResponse {
	id: string;
	email: string;
	role: UserRole;
	token: string;
	invite_url: string;
	expires_at: string;
}

export interface ValidateInviteResponse {
	email: string;
	role: UserRole;
}

export interface ApiKey {
	id: string;
	label: string;
	key_prefix: string;
	is_active: boolean;
	expires_at: string | null;
	created_at: string;
	last_used_at: string | null;
	scopes: KeyScope[];
}

export interface CreateKeyResponse {
	id: string;
	key: string;
	label: string;
	key_prefix: string;
	expires_at: string | null;
	scopes: KeyScope[];
}

export interface Memory {
	id: string;
	api_key_id: string;
	git_remote: string | null;
	scope: string;
	summary: string;
	metadata: string | null;
	created_at: string;
	workspace_id: string | null;
	title: string | null;
	slug: string | null;
	memory_type: string | null;
	path: string | null;
	updated_at: string | null;
	deleted_at: string | null;
}

export interface MemoriesResponse {
	memories: Memory[];
	total: number;
}

export interface StatsResponse {
	memories: number;
	keys: { total: number; active: number };
	projects: number;
	sessions: { total: number; active: number };
	workspaces: number;
}

export interface Workspace {
	id: string;
	name: string;
	created_by: string;
	created_at: string;
	project_count: number;
}

export interface WorkspaceDetail extends Workspace {
	projects: string[];
}

export interface WorkspacesResponse {
	workspaces: Workspace[];
}

export interface FiltersResponse {
	projects: string[];
	scopes: string[];
	types: string[];
	paths: string[];
}

export interface KnowledgeTreeProject {
	project: string;
	workspace: string | null;
	workspace_id: string | null;
	types: Record<string, number>;
	total: number;
}

export interface KnowledgeTreeWorkspace {
	workspace: string;
	workspace_id: string | null;
	projects: KnowledgeTreeProject[];
	total: number;
}

export interface KnowledgeTreeResponse {
	workspaces: KnowledgeTreeWorkspace[];
	projects: KnowledgeTreeProject[];
}

export interface SearchResult {
	score: number;
	id: string;
	memory_id?: string;
	api_key_id: string;
	git_remote: string | null;
	scope: string;
	summary: string;
	metadata: string | null;
	created_at: string;
	memory_type?: string | null;
	title?: string | null;
	path?: string | null;
}

export interface SearchResponse {
	results: SearchResult[];
}

export interface Session {
	id: string;
	claude_session_id: string;
	api_key_id: string;
	project: string | null;
	status: string;
	summary: string | null;
	started_at: string;
	ended_at: string | null;
	observation_count: number;
}

export interface SessionsResponse {
	sessions: Session[];
	total: number;
}

export interface Observation {
	id: string;
	session_id: string;
	event: string;
	tool_name: string | null;
	content: string;
	compressed: number;
	created_at: string;
}

export interface SessionDetailResponse {
	session: Session;
	observations: Observation[];
}

export interface SettingsResponse {
	settings: Record<string, string | null>;
}

export interface GraphNode {
	id: string;
	summary: string;
	scope: string;
	project: string | null;
	created_at: string;
}

export interface GraphEdge {
	id: string;
	source: string;
	target: string;
	edge_type: string;
	metadata: Record<string, unknown> | null;
	created_at: string;
}

export interface GraphResponse {
	nodes: GraphNode[];
	edges: GraphEdge[];
}

// --- Telemetry types ---

export interface TelemetryOverview {
	today: { cost: number; sessions: number; turns: number };
	week: { cost: number; sessions: number; turns: number };
	month: { cost: number; sessions: number; turns: number };
}

export interface ProjectCost {
	project: string;
	total_cost_usd: number;
	session_count: number;
	total_turns: number;
	last_active: string | null;
}

export interface ModelCost {
	model: string;
	total_cost_usd: number;
	total_input_tokens: number;
	total_output_tokens: number;
	session_count: number;
}

export interface ModelDetail {
	model: string;
	session_count: number;
	total_turns: number;
	total_input_tokens: number;
	total_output_tokens: number;
	total_cache_read_tokens: number;
	total_cache_create_tokens: number;
	total_cost_usd: number;
	avg_output_per_turn: number;
	avg_input_per_turn: number;
	avg_cost_per_turn: number;
	cache_hit_rate: number;
}

export interface ToolStat {
	tool_name: string;
	call_count: number;
	failure_count: number;
	failure_rate: number;
	avg_duration_ms: number;
	p95_duration_ms: number;
}

export interface DailyCost {
	date: string;
	total_cost_usd: number;
	session_count: number;
	total_turns: number;
}

export const api = {
	setup(username: string, password: string) {
		return request<SetupResponse>("/setup", {
			method: "POST",
			body: JSON.stringify({ username, password }),
		});
	},

	login(username: string, password: string) {
		return request<LoginResponse>("/api/auth/login", {
			method: "POST",
			body: JSON.stringify({ username, password }),
		});
	},

	logout() {
		return request<{ ok: true }>("/api/auth/logout", {
			method: "POST",
		});
	},

	me() {
		return request<{ username: string; role: UserRole }>("/api/auth/me");
	},

	listKeys() {
		return request<ApiKey[]>("/api/keys");
	},

	createKey(label: string, expiresInDays?: number, scopes?: KeyScope[]) {
		const body: { label: string; expires_in?: number; scopes?: KeyScope[] } = { label, scopes };
		if (expiresInDays != null) {
			body.expires_in = expiresInDays * 86400;
		}
		return request<CreateKeyResponse>("/api/keys", {
			method: "POST",
			body: JSON.stringify(body),
		});
	},

	revokeKey(id: string) {
		return request<{ id: string; revoked: true }>(`/api/keys/${encodeURIComponent(id)}`, {
			method: "DELETE",
		});
	},

	getStats() {
		return request<StatsResponse>("/api/admin/stats");
	},

	getFilters() {
		return request<FiltersResponse>("/api/admin/filters");
	},

	listMemories(opts?: {
		git_remote?: string;
		scope?: string;
		memory_type?: string;
		path?: string;
		include_deleted?: boolean;
		limit?: number;
		offset?: number;
	}) {
		const params = new URLSearchParams();
		if (opts?.git_remote) params.set("git_remote", opts.git_remote);
		if (opts?.scope) params.set("scope", opts.scope);
		if (opts?.memory_type) params.set("memory_type", opts.memory_type);
		if (opts?.path) params.set("path", opts.path);
		if (opts?.include_deleted) params.set("include_deleted", "true");
		if (opts?.limit) params.set("limit", String(opts.limit));
		if (opts?.offset) params.set("offset", String(opts.offset));
		const qs = params.toString();
		return request<MemoriesResponse>(`/api/admin/memories${qs ? `?${qs}` : ""}`);
	},

	getKnowledgeTree() {
		return request<KnowledgeTreeResponse>("/api/admin/knowledge/tree");
	},

	searchMemories(query: string, opts?: { git_remote?: string; scope?: string; limit?: number }) {
		return request<SearchResponse>("/api/admin/search", {
			method: "POST",
			body: JSON.stringify({ query, ...opts }),
		});
	},

	deleteMemory(id: string) {
		return request<{ id: string; soft_deleted: true }>(
			`/api/admin/memories/${encodeURIComponent(id)}`,
			{ method: "DELETE" },
		);
	},

	restoreMemory(id: string) {
		return request<{ id: string; restored: true }>(
			`/api/admin/memories/${encodeURIComponent(id)}/restore`,
			{ method: "POST" },
		);
	},

	// --- Auth providers ---

	getAuthProviders() {
		return request<AuthProviders>("/api/auth/providers");
	},

	// --- User management (admin) ---

	listUsers() {
		return request<User[]>("/api/users");
	},

	createUser(username: string, password: string, role?: UserRole) {
		return request<{ id: string; username: string; role: UserRole }>("/api/users", {
			method: "POST",
			body: JSON.stringify({ username, password, role }),
		});
	},

	deleteUserAccount(id: string) {
		return request<{ id: string; deleted: true }>(`/api/users/${encodeURIComponent(id)}`, {
			method: "DELETE",
		});
	},

	// --- Invites (admin) ---

	createInvite(email: string, opts?: { role?: UserRole; expires_in_days?: number }) {
		return request<CreateInviteResponse>("/api/invites", {
			method: "POST",
			body: JSON.stringify({ email, ...opts }),
		});
	},

	listInvites() {
		return request<Invite[]>("/api/invites");
	},

	deleteInvite(id: string) {
		return request<{ id: string; deleted: true }>(`/api/invites/${encodeURIComponent(id)}`, {
			method: "DELETE",
		});
	},

	// --- Invites (public) ---

	validateInvite(token: string) {
		return request<ValidateInviteResponse>(`/api/invites/${encodeURIComponent(token)}/validate`);
	},

	acceptInvite(token: string, username: string, password: string) {
		return request<{ id: string; username: string; role: UserRole }>(
			`/api/invites/${encodeURIComponent(token)}/accept`,
			{
				method: "POST",
				body: JSON.stringify({ username, password }),
			},
		);
	},

	// --- Sessions ---

	listSessions(opts?: {
		project?: string;
		status?: string;
		limit?: number;
		offset?: number;
	}) {
		const params = new URLSearchParams();
		if (opts?.project) params.set("project", opts.project);
		if (opts?.status) params.set("status", opts.status);
		if (opts?.limit) params.set("limit", String(opts.limit));
		if (opts?.offset) params.set("offset", String(opts.offset));
		const qs = params.toString();
		return request<SessionsResponse>(`/api/admin/sessions${qs ? `?${qs}` : ""}`);
	},

	getSession(id: string) {
		return request<SessionDetailResponse>(`/api/admin/sessions/${encodeURIComponent(id)}`);
	},

	deleteSession(id: string) {
		return request<{ id: string; deleted: true }>(`/api/admin/sessions/${encodeURIComponent(id)}`, {
			method: "DELETE",
		});
	},

	// --- Settings ---

	getSettings() {
		return request<SettingsResponse>("/api/admin/settings");
	},

	updateSettings(settings: Record<string, string | null>) {
		return request<{ ok: true }>("/api/admin/settings", {
			method: "PUT",
			body: JSON.stringify(settings),
		});
	},

	// --- Graph ---

	getGraph(opts?: { project?: string; scope?: string; limit?: number }) {
		const params = new URLSearchParams();
		if (opts?.project) params.set("project", opts.project);
		if (opts?.scope) params.set("scope", opts.scope);
		if (opts?.limit) params.set("limit", String(opts.limit));
		const qs = params.toString();
		return request<GraphResponse>(`/api/graph${qs ? `?${qs}` : ""}`);
	},

	// --- Workspaces ---

	listWorkspaces() {
		return request<WorkspacesResponse>("/api/admin/workspaces");
	},

	createWorkspace(name: string) {
		return request<{ id: string; name: string }>("/api/admin/workspaces", {
			method: "POST",
			body: JSON.stringify({ name }),
		});
	},

	getWorkspace(id: string) {
		return request<WorkspaceDetail>(`/api/admin/workspaces/${encodeURIComponent(id)}`);
	},

	updateWorkspace(id: string, name: string) {
		return request<{ ok: true }>(`/api/admin/workspaces/${encodeURIComponent(id)}`, {
			method: "PUT",
			body: JSON.stringify({ name }),
		});
	},

	deleteWorkspace(id: string) {
		return request<{ id: string; deleted: true }>(
			`/api/admin/workspaces/${encodeURIComponent(id)}`,
			{ method: "DELETE" },
		);
	},

	assignProjectToWorkspace(workspaceId: string, gitRemote: string) {
		return request<{ workspace_id: string; git_remote: string }>(
			`/api/admin/workspaces/${encodeURIComponent(workspaceId)}/projects`,
			{
				method: "POST",
				body: JSON.stringify({ git_remote: gitRemote }),
			},
		);
	},

	removeProjectFromWorkspace(workspaceId: string, gitRemote: string) {
		return request<{ git_remote: string; deleted: true }>(
			`/api/admin/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(gitRemote)}`,
			{ method: "DELETE" },
		);
	},

	getWorkspaceAutoDetect() {
		return request<{ enabled: boolean }>("/api/admin/user-settings/workspace-auto-detect");
	},

	setWorkspaceAutoDetect(enabled: boolean) {
		return request<{ ok: true }>("/api/admin/user-settings/workspace-auto-detect", {
			method: "PUT",
			body: JSON.stringify({ enabled }),
		});
	},

	// --- Telemetry ---

	getTelemetryOverview() {
		return request<TelemetryOverview>("/telemetry/stats/overview");
	},

	getTelemetryProjects(from?: string, to?: string, allUsers = false) {
		const params = new URLSearchParams();
		if (allUsers) params.set("all", "1");
		if (from) params.set("from", from);
		if (to) params.set("to", to);
		const qs = params.toString();
		return request<ProjectCost[]>(`/telemetry/stats/projects${qs ? `?${qs}` : ""}`);
	},

	getTelemetryModels(from?: string, to?: string) {
		const params = new URLSearchParams();
		if (from) params.set("from", from);
		if (to) params.set("to", to);
		const qs = params.toString();
		return request<ModelCost[]>(`/telemetry/stats/models${qs ? `?${qs}` : ""}`);
	},

	getModelDetails(from?: string, to?: string) {
		const params = new URLSearchParams();
		if (from) params.set("from", from);
		if (to) params.set("to", to);
		const qs = params.toString();
		return request<ModelDetail[]>(`/telemetry/stats/models/detail${qs ? `?${qs}` : ""}`);
	},

	getTelemetryTools(from?: string, to?: string) {
		const params = new URLSearchParams();
		if (from) params.set("from", from);
		if (to) params.set("to", to);
		const qs = params.toString();
		return request<ToolStat[]>(`/telemetry/stats/tools${qs ? `?${qs}` : ""}`);
	},

	getTelemetryDaily(from?: string, to?: string) {
		const params = new URLSearchParams();
		if (from) params.set("from", from);
		if (to) params.set("to", to);
		const qs = params.toString();
		return request<DailyCost[]>(`/telemetry/stats/daily${qs ? `?${qs}` : ""}`);
	},

	getDailyBreakdown(by: BreakdownDimension, from: string, allUsers = false) {
		const params = new URLSearchParams({ by, from });
		if (allUsers) params.set("all", "1");
		return request<DailyBreakdownRow[]>(`/telemetry/stats/daily-breakdown?${params}`);
	},

	getAgents(allUsers = false) {
		return request<AgentCount[]>(`/telemetry/agents${allUsers ? "?all=1" : ""}`);
	},

	getSources(allUsers = false) {
		return request<SourceSummary[]>(`/telemetry/sources${allUsers ? "?all=1" : ""}`);
	},

	getSkills(days: number) {
		return request<SkillReport[]>(`/telemetry/skills?days=${days}`);
	},

	getRateLimits() {
		return request<RateLimit[]>("/telemetry/rate-limits");
	},

	getRateLimitHistory(agent: string, window: string, from: string) {
		const params = new URLSearchParams({ agent, window, from });
		return request<RateLimit[]>(`/telemetry/rate-limits/history?${params}`);
	},

	getTraces(opts?: {
		project?: string;
		model?: string;
		status?: string;
		agent?: string;
		limit?: number;
		offset?: number;
		allUsers?: boolean;
	}) {
		const params = new URLSearchParams();
		if (opts?.project) params.set("project", opts.project);
		if (opts?.model) params.set("model", opts.model);
		if (opts?.status) params.set("status", opts.status);
		if (opts?.agent) params.set("agent", opts.agent);
		if (opts?.allUsers) params.set("all", "1");
		if (opts?.limit) params.set("limit", String(opts.limit));
		if (opts?.offset) params.set("offset", String(opts.offset));
		const qs = params.toString();
		return request<TraceRow[]>(`/telemetry/traces${qs ? `?${qs}` : ""}`);
	},

	getSessions(opts: {
		from?: string;
		project?: string;
		agent?: string;
		status?: string;
		q?: string;
		allUsers?: boolean;
		limit: number;
		offset: number;
	}) {
		const params = new URLSearchParams();
		if (opts.from) params.set("from", opts.from);
		if (opts.project) params.set("project", opts.project);
		if (opts.agent) params.set("agent", opts.agent);
		if (opts.status) params.set("status", opts.status);
		if (opts.q) params.set("q", opts.q);
		if (opts.allUsers) params.set("all", "1");
		params.set("limit", String(opts.limit));
		params.set("offset", String(opts.offset));
		return request<SessionRow[]>(`/telemetry/sessions?${params}`);
	},

	getLive() {
		return request<LiveSession[]>("/telemetry/live");
	},

	getSessionDetail(traceId: string) {
		return request<SessionDetail>(`/telemetry/sessions/${encodeURIComponent(traceId)}/events`);
	},

	getSessionSpan(traceId: string, spanId: string) {
		return request<SpanRow>(
			`/telemetry/sessions/${encodeURIComponent(traceId)}/spans/${encodeURIComponent(spanId)}`,
		);
	},

	getTraceDetail(traceId: string) {
		return request<TraceDetail>(`/telemetry/traces/${encodeURIComponent(traceId)}`);
	},
};
