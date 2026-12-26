import { invoke } from "@tauri-apps/api/core";

/** What the Rust side knows about the app's connection. */
export interface Settings {
	configured: boolean;
	mode: "remote" | "local" | null;
	url: string | null;
}

export interface Tool {
	name: string;
	label: string;
	detected: boolean;
	enabled: boolean;
	files: number;
	files_pending: number;
}

export interface CollectorStatus {
	installed: boolean;
	running: boolean;
	tools: Tool[];
	spool_bytes: number;
	log_path: string;
}

export interface ClaudeSettings {
	changes: string[];
	other_endpoint: string | null;
	short_retention: number | null;
	path: string;
	backup: string | null;
}

export interface ClaudeChoices {
	replaceEndpoint: boolean;
	keepTranscripts: boolean;
}

interface ApiResponse {
	status: number;
	body: string;
}

export const backend = {
	settings: () => invoke<Settings>("get_settings"),
	connect: (url: string, apiKey: string) => invoke<Settings>("connect", { url, apiKey }),
	disconnect: () => invoke<Settings>("disconnect"),
	setupLocal: () => invoke<Settings>("setup_local"),
	collectorStatus: () => invoke<CollectorStatus>("collector_status"),
	installCollector: () => invoke<CollectorStatus>("collector_install"),
	setTool: (name: string, enabled: boolean) =>
		invoke<CollectorStatus>("collector_set_tool", { name, enabled }),
	claudeSettings: (choices: ClaudeChoices, apply: boolean) =>
		invoke<ClaudeSettings>("claude_settings", { ...choices, apply }),
};

/**
 * fetch() for the shared API client: the request goes through the Rust side,
 * which adds the API key and sends it to the configured server.
 */
export async function backendFetch(path: string, init: RequestInit): Promise<Response> {
	const body = typeof init.body === "string" ? init.body : null;
	const res = await invoke<ApiResponse>("api", { method: init.method ?? "GET", path, body });
	const empty = res.status === 204 || res.status === 304;
	return new Response(empty ? null : res.body, {
		status: res.status,
		headers: { "Content-Type": "application/json" },
	});
}
