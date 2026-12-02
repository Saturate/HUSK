import type { SpanKind } from "./telemetry.js";

function sha256Hex(input: string): string {
	return new Bun.CryptoHasher("sha256").update(input).digest("hex");
}

/**
 * Trace ID for an agent session. Every ingest path (OTLP logs, session-log
 * events) must derive it the same way so their spans land on one trace.
 */
export function traceIdForSession(sessionId: string): string {
	return sha256Hex(sessionId).slice(0, 32);
}

/**
 * Span ID derived from the key both sources share (request_id for turns,
 * tool_use_id for tools), so the second source updates the first one's span
 * instead of creating a duplicate.
 */
export function deterministicSpanId(traceId: string, kind: SpanKind, key: string): string {
	return sha256Hex(`${traceId}|${kind}|${key}`).slice(0, 16);
}
