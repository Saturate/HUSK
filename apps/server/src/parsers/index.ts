import type { RawEvent } from "../raw-archive.js";
import type { TelemetryProvider } from "../telemetry.js";
import { parseClaudeCode } from "./claude-code.js";
import { parseClaudeUsage } from "./claude-usage.js";
import { parseCodex } from "./codex.js";
import { parseOpenCode } from "./opencode.js";
import { parsePi } from "./pi.js";

export interface ParseContext {
	provider: TelemetryProvider;
	apiKeyId: string;
}

export interface ParseResult {
	spans: number;
	traces: number;
	rejected: number;
}

/** Turns one source's raw events into traces and spans. Must be idempotent. */
export type EventParser = (events: RawEvent[], ctx: ParseContext) => Promise<ParseResult>;

const parsers = new Map<string, EventParser>();

export function registerParser(source: string, parser: EventParser): void {
	parsers.set(source, parser);
}

/** Sources without a parser are archived only; `reparse.ts` can pick them up later. */
export async function parseEvents(events: RawEvent[], ctx: ParseContext): Promise<ParseResult> {
	const bySource = new Map<string, RawEvent[]>();
	for (const e of events) {
		const list = bySource.get(e.source) ?? [];
		list.push(e);
		bySource.set(e.source, list);
	}

	const total: ParseResult = { spans: 0, traces: 0, rejected: 0 };
	for (const [source, list] of bySource) {
		const parser = parsers.get(source);
		if (!parser) continue;
		const result = await parser(list, ctx);
		total.spans += result.spans;
		total.traces += result.traces;
		total.rejected += result.rejected;
	}
	return total;
}

registerParser("claude-code", parseClaudeCode);
registerParser("claude-code-usage", parseClaudeUsage);
registerParser("codex", parseCodex);
registerParser("pi", parsePi);
registerParser("opencode", parseOpenCode);
