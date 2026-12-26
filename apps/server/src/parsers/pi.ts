import { getLogger } from "@logtape/logtape";
import { z } from "zod";
import { isTransientDbError } from "../db-errors.js";
import { deterministicSpanId, traceIdForSession } from "../span-ids.js";
import type { UpsertSpanParams } from "../span-merge.js";
import { canWriteTrace } from "../trace-ownership.js";
import { MAX_OUTPUT, outputText, titleFromPrompt } from "./content.js";
import type { EventParser } from "./index.js";
import { projectName } from "./project.js";

const log = getLogger(["husk", "parser", "pi"]);

/**
 * pi coding agent sessions: ~/.pi/agent/sessions/--<cwd>--/<ts>_<uuid>.jsonl.
 * The session id is in the file name; only the first line repeats it.
 */
const SESSION_FROM_FILE =
	/_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

const count = z.number().int().nonnegative().optional().catch(undefined);
const money = z.number().nonnegative().optional().catch(undefined);

const lineSchema = z.looseObject({
	type: z.string(),
	id: z.string().optional(),
	timestamp: z.string(),
	message: z
		.looseObject({
			role: z.string(),
			model: z.string().optional(),
			responseId: z.string().optional(),
			content: z.array(z.looseObject({ type: z.string() })).default([]),
			usage: z
				.looseObject({
					input: count,
					output: count,
					cacheRead: count,
					cacheWrite: count,
					cost: z.looseObject({ total: money }).optional(),
				})
				.optional(),
			toolCallId: z.string().optional(),
			toolName: z.string().optional(),
			isError: z.boolean().optional(),
		})
		.optional(),
});

const toolCallBlock = z.looseObject({
	type: z.literal("toolCall"),
	id: z.string(),
	name: z.string(),
	arguments: z.unknown(),
});
const textBlock = z.looseObject({ type: z.literal("text"), text: z.string() });

const MAX_SUMMARY = 2000;

function summarizeArguments(args: unknown): string | null {
	if (args === null || args === undefined) return null;
	if (typeof args === "object" && !Array.isArray(args)) {
		const obj: Record<string, unknown> = { ...args };
		for (const key of ["command", "path", "file_path", "pattern", "url", "query"]) {
			const v = obj[key];
			if (typeof v === "string" && v.length > 0) return v.slice(0, MAX_SUMMARY);
		}
	}
	return JSON.stringify(args).slice(0, MAX_SUMMARY);
}

export const parsePi: EventParser = async (events, { provider, apiKeyId }) => {
	const allowed = new Map<string, boolean>();
	const touched = new Set<string>();
	let spans = 0;
	let failed = 0;
	let rejected = 0;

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

			const traceId = traceIdForSession(sessionId);
			if (!allowed.has(traceId)) {
				const existing = await provider.getTrace(traceId);
				allowed.set(traceId, !existing || canWriteTrace(existing, apiKeyId));
			}
			if (!allowed.get(traceId)) {
				rejected++;
				continue;
			}

			const trace = await provider.ensureTrace({
				traceId,
				apiKeyId,
				project: projectName(event.project),
				gitBranch: event.project?.git_branch ?? null,
				agentType: "pi",
				startedAt: ts,
			});
			// Re-check: another user may have created the trace between the two calls.
			if (!canWriteTrace(trace, apiKeyId)) {
				allowed.set(traceId, false);
				rejected++;
				continue;
			}
			touched.add(traceId);

			if (line.type === "compaction") {
				await upsert({
					traceId,
					spanId: deterministicSpanId(traceId, "compaction", line.id ?? ts),
					kind: "compaction",
					name: "compaction",
					startedAt: ts,
					endedAt: ts,
				});
				continue;
			}

			const msg = line.message;
			if (line.type !== "message" || !msg) continue;

			if (msg.role === "assistant") {
				const turnKey = msg.responseId ?? line.id;
				if (!turnKey) continue;
				const turnSpanId = deterministicSpanId(traceId, "turn", turnKey);
				const usage = msg.usage;
				await upsert({
					traceId,
					spanId: turnSpanId,
					kind: "turn",
					name: "turn",
					startedAt: ts,
					endedAt: ts,
					model: msg.model ?? null,
					inputTokens: usage?.input ?? 0,
					outputTokens: usage?.output ?? 0,
					cacheReadTokens: usage?.cacheRead ?? 0,
					cacheCreateTokens: usage?.cacheWrite ?? 0,
					// pi reports what the provider charged; no need to estimate.
					costUsd: usage?.cost?.total ?? null,
					attributes: { request_id: turnKey },
				});
				const reply = msg.content
					.flatMap((b) => {
						const t = textBlock.safeParse(b);
						return t.success ? [t.data.text] : [];
					})
					.join("\n");
				if (reply.trim()) {
					await upsert({
						traceId,
						spanId: deterministicSpanId(traceId, "reply", line.id ?? `${turnKey}@${ts}`),
						parentSpanId: turnSpanId,
						kind: "reply",
						name: "reply",
						startedAt: ts,
						endedAt: ts,
						outputSummary: reply.slice(0, MAX_OUTPUT),
					});
				}
				for (const block of msg.content) {
					const call = toolCallBlock.safeParse(block);
					if (!call.success) continue;
					await upsert({
						traceId,
						spanId: deterministicSpanId(traceId, "tool", call.data.id),
						parentSpanId: turnSpanId,
						kind: "tool",
						name: `tool/${call.data.name}`,
						startedAt: ts,
						toolName: call.data.name,
						inputSummary: summarizeArguments(call.data.arguments),
						attributes: { tool_use_id: call.data.id },
					});
				}
				continue;
			}

			if (msg.role === "toolResult" && msg.toolCallId) {
				await upsert({
					traceId,
					spanId: deterministicSpanId(traceId, "tool", msg.toolCallId),
					kind: "tool",
					name: msg.toolName ? `tool/${msg.toolName}` : "tool",
					startedAt: ts,
					endedAt: ts,
					toolName: msg.toolName ?? null,
					outputSize: JSON.stringify(msg.content).length,
					outputSummary: outputText(msg.content),
					status: msg.isError ? "error" : "ok",
					attributes: { tool_use_id: msg.toolCallId },
				});
				continue;
			}

			if (msg.role === "user") {
				const text = msg.content
					.flatMap((b) => {
						const t = textBlock.safeParse(b);
						return t.success ? [t.data.text] : [];
					})
					.join("\n");
				if (!text) continue;
				await upsert({
					traceId,
					spanId: deterministicSpanId(traceId, "prompt", line.id ?? ts),
					kind: "prompt",
					name: "prompt",
					startedAt: ts,
					endedAt: ts,
					inputSummary: text.slice(0, MAX_SUMMARY),
					attributes: { prompt_length: text.length },
				});
				const title = titleFromPrompt(text);
				if (title) await provider.setTraceTitle(traceId, title, "prompt");
			}
		} catch (err) {
			if (isTransientDbError(err)) throw err;
			// One bad line must not fail the batch: the collector would resend it
			// and stall on it forever.
			failed++;
			log.warn("pi line at {file}:{offset} skipped: {error}", {
				file: event.file,
				offset: event.offset,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	for (const traceId of touched) await provider.recomputeTraceTotals(traceId);
	if (failed > 0) log.warn("pi parser skipped {failed} lines", { failed });
	return { spans, traces: touched.size, rejected };
};
