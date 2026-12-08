import { invoke } from "@tauri-apps/api/core";

/** What the Rust side knows about the app's connection. */
export interface Settings {
	configured: boolean;
	mode: "remote" | "local" | null;
	url: string | null;
}

interface ApiResponse {
	status: number;
	body: string;
}

export const backend = {
	settings: () => invoke<Settings>("get_settings"),
	connect: (url: string, apiKey: string) => invoke<Settings>("connect", { url, apiKey }),
	disconnect: () => invoke<Settings>("disconnect"),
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
