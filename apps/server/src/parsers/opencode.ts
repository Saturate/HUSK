import { getLogger } from "@logtape/logtape";
import { z } from "zod";
import { isTransientDbError } from "../db-errors.js";
import { deterministicSpanId, traceIdForSession } from "../span-ids.js";
import type { UpsertSpanParams } from "../span-merge.js";
import { canWriteTrace } from "../trace-ownership.js";
import { MAX_OUTPUT, outputText, titleFromPrompt } from "./content.js";
import type { EventParser } from "./index.js";
import { projectName } from "./project.js";

const log = getLogger(["husk", "parser", "opencode"]);

/**
 * opencode 2.x `session_message` rows, sent by the collector as
 * `{session_id, id, type, seq, time_created, time_updated, data}`. The
 * mapping follows clync's opencode reader (crates/clync-sessions in
 * github.com/Saturate/clync): user rows carry `text`, assistant rows carry
 * the reply with tokens, cost, model, timing and `tool` content blocks.
 */
const count = z.number().int().nonnegative().optional().catch(undefined);
const millis = z.number().int().positive().optional().catch(undefined);

const rowSchema = z.looseObject({
	session_id: z.string().min(1),
	id: z.string().min(1),
	type: z.string(),
	time_created: z.number(),
	data: z.looseObject({}),
});

const assistantSchema = z.looseObject({
	model: z.looseObject({ id: z.string().optional(), providerID: z.string().optional() }).optional(),
	time: z.looseObject({ created: millis, completed: millis }).optional(),
	tokens: z
		.looseObject({
			input: count,
			output: count,
			cache: z.looseObject({ read: count, write: count }).optional(),
		})
		.optional(),
	cost: z.number().nonnegative().optional().catch(undefined),
	content: z.array(z.looseObject({ type: z.string() })).default([]),
});

const toolBlock = z.looseObject({
	type: z.literal("tool"),
	id: z.string(),
	name: z.string(),
	state: z
		.looseObject({
			status: z.string().optional(),
			input: z.unknown(),
			output: z.unknown().optional(),
		})
		.optional(),
	time: z.looseObject({ created: millis, completed: millis }).optional(),
});

const userSchema = z.looseObject({ text: z.string().optional() });
const textBlock = z.looseObject({ type: z.literal("text"), text: z.string() });

const MAX_SUMMARY = 2000;

function iso(ms: number | undefined, fallback: number): string {
	return new Date(ms ?? fallback).toISOString();
}

function summarizeInput(input: unknown): string | null {
	if (input === null || input === undefined) return null;
	if (typeof input === "object" && !Array.isArray(input)) {
		const obj: Record<string, unknown> = { ...input };
		for (const key of ["command", "filePath", "path", "pattern", "url", "query", "description"]) {
			const v = obj[key];
			if (typeof v === "string" && v.length > 0) return v.slice(0, MAX_SUMMARY);
		}
	}
	return JSON.stringify(input).slice(0, MAX_SUMMARY);
}

export const parseOpenCode: EventParser = async (events, { provider, apiKeyId }) => {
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
			const parsed = rowSchema.safeParse(JSON.parse(event.line));
			if (!parsed.success) continue;
			const row = parsed.data;
			const traceId = traceIdForSession(row.session_id);
			const created = iso(undefined, row.time_created);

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
				agentType: "opencode",
				startedAt: created,
			});
			// Re-check: another user may have created the trace between the two calls.
			if (!canWriteTrace(trace, apiKeyId)) {
				allowed.set(traceId, false);
				rejected++;
				continue;
			}
			touched.add(traceId);

			if (row.type === "user") {
				const text = userSchema.safeParse(row.data).data?.text?.trim();
				if (!text) continue;
				await upsert({
					traceId,
					spanId: deterministicSpanId(traceId, "prompt", row.id),
					kind: "prompt",
					name: "prompt",
					startedAt: created,
					endedAt: created,
					inputSummary: text.slice(0, MAX_SUMMARY),
					attributes: { prompt_length: text.length },
				});
				const title = titleFromPrompt(text);
				if (title) await provider.setTraceTitle(traceId, title, "prompt");
				continue;
			}

			if (row.type === "compaction") {
				await upsert({
					traceId,
					spanId: deterministicSpanId(traceId, "compaction", row.id),
					kind: "compaction",
					name: "compaction",
					startedAt: created,
					endedAt: created,
				});
				continue;
			}

			if (row.type !== "assistant") continue;
			const reply = assistantSchema.safeParse(row.data);
			if (!reply.success) continue;
			const a = reply.data;
			// Token counts and cost are only final once the reply completed; an
			// unfinished one (opencode stopped mid-reply) records none rather
			// than partial numbers.
			const done = a.time?.completed !== undefined;
			const turnSpanId = deterministicSpanId(traceId, "turn", row.id);
			await upsert({
				traceId,
				spanId: turnSpanId,
				kind: "turn",
				name: "turn",
				startedAt: iso(a.time?.created, row.time_created),
				endedAt: done ? iso(a.time?.completed, row.time_created) : null,
				model: a.model?.id ?? null,
				inputTokens: done ? (a.tokens?.input ?? 0) : null,
				outputTokens: done ? (a.tokens?.output ?? 0) : null,
				cacheReadTokens: done ? (a.tokens?.cache?.read ?? 0) : null,
				cacheCreateTokens: done ? (a.tokens?.cache?.write ?? 0) : null,
				costUsd: done ? (a.cost ?? null) : null,
				attributes: { request_id: row.id, provider: a.model?.providerID },
			});

			const replyText = a.content
				.flatMap((b) => {
					const t = textBlock.safeParse(b);
					return t.success ? [t.data.text] : [];
				})
				.join("\n");
			if (replyText.trim()) {
				await upsert({
					traceId,
					spanId: deterministicSpanId(traceId, "reply", row.id),
					parentSpanId: turnSpanId,
					kind: "reply",
					name: "reply",
					startedAt: iso(a.time?.created, row.time_created),
					endedAt: done ? iso(a.time?.completed, row.time_created) : null,
					outputSummary: replyText.slice(0, MAX_OUTPUT),
				});
			}

			for (const block of a.content) {
				const tool = toolBlock.safeParse(block);
				if (!tool.success) continue;
				const status = tool.data.state?.status;
				const finished = status === "completed" || status === "error";
				await upsert({
					traceId,
					spanId: deterministicSpanId(traceId, "tool", tool.data.id),
					parentSpanId: turnSpanId,
					kind: "tool",
					name: `tool/${tool.data.name}`,
					startedAt: iso(tool.data.time?.created ?? a.time?.created, row.time_created),
					endedAt: finished ? iso(tool.data.time?.completed, row.time_created) : null,
					toolName: tool.data.name,
					inputSummary: summarizeInput(tool.data.state?.input),
					outputSummary: outputText(tool.data.state?.output),
					// Only completed calls succeeded; cut-off ones never produced output.
					status: status === "completed" ? "ok" : "error",
					attributes: { tool_use_id: tool.data.id },
				});
			}
		} catch (err) {
			if (isTransientDbError(err)) throw err;
			// One bad row must not fail the batch: the collector would resend it
			// and stall on it forever.
			failed++;
			log.warn("opencode row at {file}:{offset} skipped: {error}", {
				file: event.file,
				offset: event.offset,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	for (const traceId of touched) await provider.recomputeTraceTotals(traceId);
	if (failed > 0) log.warn("opencode parser skipped {failed} rows", { failed });
	return { spans, traces: touched.size, rejected };
};
