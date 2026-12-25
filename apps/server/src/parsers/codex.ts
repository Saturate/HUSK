import { getLogger } from "@logtape/logtape";
import { z } from "zod";
import { recordCodexRun } from "../codex-runs.js";
import { isTransientDbError } from "../db-errors.js";
import { recordRateLimit, windowForMinutes } from "../rate-limits.js";
import { deterministicSpanId, traceIdForSession } from "../span-ids.js";
import type { UpsertSpanParams } from "../span-merge.js";
import { canWriteTrace } from "../trace-ownership.js";
import { MAX_OUTPUT, isHarnessText, outputText, titleFromPrompt } from "./content.js";
import type { EventParser } from "./index.js";
import { projectName } from "./project.js";

const log = getLogger(["husk", "parser", "codex"]);

/**
 * Codex CLI rollouts: ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl.
 * Only some lines name the session, but every file name does, so the
 * session comes from the file. Unknown line types stay in the raw archive.
 */
const SESSION_FROM_FILE =
	/rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

const count = z.number().int().nonnegative().optional().catch(undefined);

const lineSchema = z.looseObject({
	timestamp: z.string(),
	type: z.string(),
	payload: z.looseObject({}).optional(),
});

const scriptedSession = z.union([
	z.looseObject({ id: z.string(), originator: z.literal("Claude Code"), source: z.string() }),
	z.looseObject({ id: z.string(), originator: z.literal("codex_exec"), source: z.literal("exec") }),
]);
const turnContext = z.looseObject({ model: z.string().optional() });
const limitWindow = z
	.looseObject({
		used_percent: z.number(),
		window_minutes: z.number().int().positive(),
		resets_at: z.number().int().nullish(),
	})
	.nullish()
	.catch(undefined);
const tokenCount = z.looseObject({
	type: z.literal("token_count"),
	rate_limits: z.looseObject({ primary: limitWindow, secondary: limitWindow }).nullish(),
});
const tokenRecord = z.looseObject({
	response_id: z.string(),
	model: z.string().optional(),
	usage: z.looseObject({
		input_tokens: count,
		cached_input_tokens: count,
		cache_write_input_tokens: count,
		output_tokens: count,
	}),
});
const message = z.looseObject({
	type: z.literal("message"),
	role: z.string(),
	id: z.string().optional(),
	content: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })).default([]),
});
const toolCall = z.looseObject({
	type: z.enum(["function_call", "custom_tool_call"]),
	call_id: z.string(),
	name: z.string(),
	arguments: z.string().optional(),
	input: z.string().optional(),
});
const toolOutput = z.looseObject({
	type: z.enum(["function_call_output", "custom_tool_call_output"]),
	call_id: z.string(),
	output: z.unknown(),
});

const MAX_SUMMARY = 2000;
const TASK_TAG = /^\s*<task>\s*/;

function isInjectedBlock(text: string): boolean {
	return isHarnessText(text) || (text.trimStart().startsWith("<") && !TASK_TAG.test(text));
}

function summarizeArguments(raw: string | undefined): string | null {
	if (!raw) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			const obj: Record<string, unknown> = { ...parsed };
			const command = obj.command;
			if (Array.isArray(command) && command.every((c) => typeof c === "string")) {
				return command.join(" ").slice(0, MAX_SUMMARY);
			}
			if (typeof command === "string") return command.slice(0, MAX_SUMMARY);
		}
	} catch {
		// not JSON: use as-is
	}
	return raw.slice(0, MAX_SUMMARY);
}

export const parseCodex: EventParser = async (events, { provider, apiKeyId }) => {
	const allowed = new Map<string, boolean>();
	const touched = new Set<string>();
	// The model is set per turn on turn_context lines, not on token records.
	const modelByFile = new Map<string, string>();
	let spans = 0;
	let failed = 0;

	const upsert = async (params: Omit<UpsertSpanParams, "source">) => {
		await provider.upsertSpan({ ...params, source: "transcript" });
		spans++;
	};

	for (const event of events) {
		try {
			const sessionId = SESSION_FROM_FILE.exec(event.file)?.[1]?.toLowerCase();
			if (!sessionId) continue;
			const parsed = lineSchema.safeParse(JSON.parse(event.line));
			if (!parsed.success) continue;
			const line = parsed.data;
			const tsMs = Date.parse(line.timestamp);
			if (Number.isNaN(tsMs)) continue;
			const ts = new Date(tsMs).toISOString();
			const payload = line.payload ?? {};

			const traceId = traceIdForSession(sessionId);
			if (!allowed.has(traceId)) {
				const existing = await provider.getTrace(traceId);
				allowed.set(traceId, !existing || canWriteTrace(existing, apiKeyId));
			}
			if (!allowed.get(traceId)) continue;

			const trace = await provider.ensureTrace({
				traceId,
				apiKeyId,
				project: projectName(event.project),
				gitBranch: event.project?.git_branch ?? null,
				agentType: "codex",
				startedAt: ts,
			});
			// Re-check: another user may have created the trace between the two calls.
			if (!canWriteTrace(trace, apiKeyId)) {
				allowed.set(traceId, false);
				continue;
			}
			touched.add(traceId);

			if (line.type === "session_meta") {
				// A subagent's file repeats its parent's session_meta after its own.
				const scripted = scriptedSession.safeParse(payload);
				if (scripted.data?.id.toLowerCase() === sessionId) {
					recordCodexRun({ apiKeyId, traceId, startedAt: ts });
				}
				continue;
			}

			if (line.type === "event_msg") {
				const tc = tokenCount.safeParse(payload);
				for (const w of [tc.data?.rate_limits?.primary, tc.data?.rate_limits?.secondary]) {
					if (!w) continue;
					recordRateLimit({
						apiKeyId,
						agent: "codex",
						sessionId,
						window: windowForMinutes(w.window_minutes),
						usedPercent: w.used_percent,
						resetsAt: w.resets_at ?? null,
						observedAt: ts,
					});
				}
				continue;
			}

			if (line.type === "turn_context") {
				const ctx = turnContext.safeParse(payload);
				if (ctx.success && ctx.data.model) modelByFile.set(event.file, ctx.data.model);
				continue;
			}

			if (line.type === "token_usage_record") {
				const rec = tokenRecord.safeParse(payload);
				if (!rec.success) continue;
				const u = rec.data.usage;
				const cached = u.cached_input_tokens ?? 0;
				await upsert({
					traceId,
					spanId: deterministicSpanId(traceId, "turn", rec.data.response_id),
					kind: "turn",
					name: "turn",
					startedAt: ts,
					endedAt: ts,
					model: rec.data.model ?? modelByFile.get(event.file) ?? null,
					// OpenAI counts cached tokens inside input_tokens.
					inputTokens: Math.max((u.input_tokens ?? 0) - cached, 0),
					outputTokens: u.output_tokens ?? 0,
					cacheReadTokens: cached,
					cacheCreateTokens: u.cache_write_input_tokens ?? 0,
					attributes: { request_id: rec.data.response_id },
				});
				// A response's tool calls come just before its usage record and
				// nothing else links them. Lines arrive in order, so the calls
				// still without a parent belong to this response, even when they
				// came in an earlier batch.
				const turnSpanId = deterministicSpanId(traceId, "turn", rec.data.response_id);
				const pending = [
					...(await provider.getSpansForTrace(traceId, "tool")),
					...(await provider.getSpansForTrace(traceId, "reply")),
				];
				for (const span of pending) {
					if (span.parent_span_id !== null || span.started_at > ts) continue;
					await upsert({
						traceId,
						spanId: span.span_id,
						parentSpanId: turnSpanId,
						kind: span.kind === "reply" ? "reply" : "tool",
						name: span.name,
						startedAt: span.started_at,
					});
				}
				continue;
			}

			if (line.type !== "response_item") continue;

			const call = toolCall.safeParse(payload);
			if (call.success) {
				await upsert({
					traceId,
					spanId: deterministicSpanId(traceId, "tool", call.data.call_id),
					kind: "tool",
					name: `tool/${call.data.name}`,
					startedAt: ts,
					toolName: call.data.name,
					inputSummary:
						call.data.type === "function_call"
							? summarizeArguments(call.data.arguments)
							: (call.data.input?.slice(0, MAX_SUMMARY) ?? null),
					attributes: { tool_use_id: call.data.call_id },
				});
				continue;
			}

			const output = toolOutput.safeParse(payload);
			if (output.success) {
				await upsert({
					traceId,
					spanId: deterministicSpanId(traceId, "tool", output.data.call_id),
					kind: "tool",
					name: "tool",
					startedAt: ts,
					endedAt: ts,
					outputSize: JSON.stringify(output.data.output ?? "").length,
					outputSummary: outputText(output.data.output),
					attributes: { tool_use_id: output.data.call_id },
				});
				continue;
			}

			const msg = message.safeParse(payload);
			if (msg.success && msg.data.role === "assistant") {
				const text = msg.data.content
					.flatMap((c) => (c.type === "output_text" && c.text ? [c.text] : []))
					.join("\n");
				if (text.trim()) {
					await upsert({
						traceId,
						spanId: deterministicSpanId(traceId, "reply", msg.data.id ?? `${event.offset}`),
						kind: "reply",
						name: "reply",
						startedAt: ts,
						endedAt: ts,
						outputSummary: text.slice(0, MAX_OUTPUT),
					});
				}
				continue;
			}
			if (msg.success && msg.data.role === "user") {
				const text = msg.data.content
					.flatMap((c) => (c.type === "input_text" && c.text ? [c.text] : []))
					.join("\n");
				// Codex injects environment and instruction blocks as user messages.
				if (!text || isInjectedBlock(text)) continue;
				await upsert({
					traceId,
					spanId: deterministicSpanId(traceId, "prompt", msg.data.id ?? `${event.offset}`),
					kind: "prompt",
					name: "prompt",
					startedAt: ts,
					endedAt: ts,
					inputSummary: text.slice(0, MAX_SUMMARY),
					attributes: { prompt_length: text.length },
				});
				const title = titleFromPrompt(text.replace(TASK_TAG, ""));
				if (title) await provider.setTraceTitle(traceId, title, "prompt");
			}
		} catch (err) {
			if (isTransientDbError(err)) throw err;
			// One bad line must not fail the batch: the collector would resend it
			// and stall on it forever.
			failed++;
			log.warn("Codex line at {file}:{offset} skipped: {error}", {
				file: event.file,
				offset: event.offset,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	for (const traceId of touched) await provider.recomputeTraceTotals(traceId);
	if (failed > 0) log.warn("Codex parser skipped {failed} lines", { failed });
	return { spans, traces: touched.size };
};
