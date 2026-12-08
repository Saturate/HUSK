/**
 * What an API key may do: `ingest` sends telemetry (collector, OTLP),
 * `memory` uses memory tools (MCP, memory ingest, session hooks), `app`
 * reads the API as its owner, with a plain user's rights.
 */
export const KEY_SCOPES = ["ingest", "memory", "app"] as const;
export type KeyScope = (typeof KEY_SCOPES)[number];

/** Keys created without scopes can do what every key could before scopes existed. */
export const DEFAULT_KEY_SCOPES: readonly KeyScope[] = ["ingest", "memory"];

export function isKeyScope(value: unknown): value is KeyScope {
	return KEY_SCOPES.some((s) => s === value);
}
