import { getLogger } from "@logtape/logtape";
import { z } from "zod";
import { launchesCodex, recordCodexLaunch } from "../codex-runs.js";
import { calculateCost } from "../cost.js";
import { isTransientDbError } from "../db-errors.js";
import { deterministicSpanId, traceIdForSession } from "../span-ids.js";
import type { UpsertSpanParams } from "../span-merge.js";
import { canWriteTrace } from "../trace-ownership.js";
import { MAX_OUTPUT, clampTitle, outputText, titleFromPrompt } from "./content.js";
import type { EventParser } from "./index.js";
import { projectName } from "./project.js";

const log = getLogger(["husk", "parser", "claude-code"]);

/**
 * Claude Code transcript lines (~/.claude/projects/<dir>/<session>.jsonl and
 * <session>/subagents/agent-*.jsonl). The format changes between releases, so
 * every field is optional and unknown line types are ignored here (they are
 * still in the raw archive).
 */
// Token columns are integers; a malformed count is dropped rather than
// failing the whole line (or, on Postgres, the whole batch).
const tokenCount = z.number().int().nonnegative().optional().catch(undefined);
const usageSchema = z.object({
	input_tokens: tokenCount,
	output_tokens: tokenCount,
	cache_read_input_tokens: tokenCount,
	cache_creation_input_tokens: tokenCount,
});

const blockSchema = z.looseObject({ type: z.string() });
const toolUseBlock = z.looseObject({
	type: z.literal("tool_use"),
	id: z.string(),
	name: z.string(),
	input: z.unknown(),
});
const toolResultBlock = z.looseObject({
	type: z.literal("tool_result"),
	tool_use_id: z.string(),
	is_error: z.boolean().optional(),
	content: z.unknown(),
});
const textBlock = z.looseObject({ type: z.literal("text"), text: z.string() });

const lineSchema = z.looseObject({
	type: z.string(),
	subtype: z.string().optional(),
	sessionId: z.string().optional(),
	uuid: z.string().optional(),
	timestamp: z.string().optional(),
	isSidechain: z.boolean().optional(),
	isMeta: z.boolean().optional(),
	agentId: z.string().optional(),
	requestId: z.string().optional(),
	promptId: z.string().optional(),
	gitBranch: z.string().optional(),
	aiTitle: z.string().optional(),
	customTitle: z.string().optional(),
	message: z
		.looseObject({
			id: z.string().optional(),
			model: z.string().optional(),
			stop_reason: z.string().nullish(),
			content: z.union([z.string(), z.array(blockSchema)]).optional(),
			usage: usageSchema.optional(),
		})
		.optional(),
});

type Line = z.infer<typeof lineSchema>;

const bashInput = z.looseObject({ command: z.string() });

const MAX_SUMMARY = 2000;
function summarizeToolInput(input: unknown): string | null {
	if (input === null || input === undefined) return null;
	if (typeof input === "object" && !Array.isArray(input)) {
		const obj: Record<string, unknown> = { ...input };
		for (const key of [
			"command",
			"file_path",
			"pattern",
			"url",
			"query",
			"description",
			"prompt",
		]) {
			const v = obj[key];
			if (typeof v === "string" && v.length > 0) return v.slice(0, MAX_SUMMARY);
		}
	}
	return JSON.stringify(input).slice(0, MAX_SUMMARY);
}

function promptText(message: Line["message"]): string | null {
	const c = message?.content;
	if (typeof c === "string") return c;
	if (Array.isArray(c)) {
		const texts = c.flatMap((b) => {
			const t = textBlock.safeParse(b);
			return t.success ? [t.data.text] : [];
		});
		return texts.length > 0 ? texts.join("\n") : null;
	}
	return null;
}

interface SubagentWindow {
	traceId: string;
	agentId: string;
	start: string;
	end: string;
	prompt: string | null;
}

export const parseClaudeCode: EventParser = async (events, { provider, apiKeyId }) => {
	const allowed = new Map<string, boolean>();
	const touched = new Set<string>();
	const subagents = new Map<string, SubagentWindow>();
	const promptTextAt = new Map<string, string>();
	// Title lines carry no timestamp; they are applied once the batch has
	// created the trace, in file order (Claude Code keeps the last of each).
	const titles: { traceId: string; title: string; source: "custom" | "ai" }[] = [];
	let spans = 0;
	let failed = 0;
	let rejected = 0;

	const upsert = async (params: Omit<UpsertSpanParams, "source">) => {
		await provider.upsertSpan({ ...params, source: "transcript" });
		spans++;
	};

	// One bad item must not fail the batch: the collector would resend it and
	// stall on it forever.
	const skip = (what: string, err: unknown) => {
		if (isTransientDbError(err)) throw err;
		failed++;
		log.warn("Claude Code {what} skipped: {error}", {
			what,
			error: err instanceof Error ? err.message : String(err),
		});
	};

	for (const event of events) {
		try {
			let line: Line;
			try {
				const parsed = lineSchema.safeParse(JSON.parse(event.line));
				if (!parsed.success) continue;
				line = parsed.data;
			} catch {
				continue;
			}
			if (line.sessionId && (line.type === "custom-title" || line.type === "ai-title")) {
				const title = clampTitle(line.customTitle ?? line.aiTitle ?? "");
				if (title) {
					titles.push({
						traceId: traceIdForSession(line.sessionId),
						title,
						source: line.type === "custom-title" ? "custom" : "ai",
					});
				}
				continue;
			}
			if (!line.sessionId || !line.timestamp) continue;
			const tsMs = Date.parse(line.timestamp);
			if (Number.isNaN(tsMs)) continue;
			const ts = new Date(tsMs).toISOString();
			const traceId = traceIdForSession(line.sessionId);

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
				gitBranch: line.gitBranch ?? event.project?.git_branch ?? null,
				agentType: "claude-code",
				startedAt: ts,
			});
			// Re-check: another user may have created the trace between the two calls.
			if (!canWriteTrace(trace, apiKeyId)) {
				allowed.set(traceId, false);
				rejected++;
				continue;
			}
			touched.add(traceId);

			const subagentSpanId =
				line.isSidechain && line.agentId
					? deterministicSpanId(traceId, "subagent", line.agentId)
					: null;
			if (line.isSidechain && line.agentId) {
				const key = `${traceId}|${line.agentId}`;
				const window = subagents.get(key) ?? {
					traceId,
					agentId: line.agentId,
					start: ts,
					end: ts,
					prompt: null,
				};
				if (Date.parse(ts) < Date.parse(window.start)) window.start = ts;
				if (Date.parse(ts) > Date.parse(window.end)) window.end = ts;
				if (!window.prompt && line.type === "user") window.prompt = promptText(line.message);
				subagents.set(key, window);
			}

			const content = Array.isArray(line.message?.content) ? line.message.content : [];

			if (line.type === "assistant" && line.requestId) {
				const model = line.message?.model ?? null;
				// Claude Code writes "<synthetic>" assistant messages (API errors,
				// interruptions) that never reached the API.
				if (model === "<synthetic>") continue;

				const usage = line.message?.usage ?? {};
				const turnSpanId = deterministicSpanId(traceId, "turn", line.requestId);
				const tokens = {
					inputTokens: usage.input_tokens ?? 0,
					outputTokens: usage.output_tokens ?? 0,
					cacheReadTokens: usage.cache_read_input_tokens ?? 0,
					cacheCreateTokens: usage.cache_creation_input_tokens ?? 0,
				};
				await upsert({
					traceId,
					spanId: turnSpanId,
					parentSpanId: subagentSpanId,
					kind: "turn",
					name: "turn",
					startedAt: ts,
					endedAt: ts,
					model,
					...tokens,
					costUsd: model ? calculateCost({ model, ...tokens }) : null,
					attributes: {
						request_id: line.requestId,
						message_id: line.message?.id,
						stop_reason: line.message?.stop_reason,
						agent_id: line.agentId,
					},
				});

				for (const block of content) {
					const text = textBlock.safeParse(block);
					if (text.success && text.data.text.trim()) {
						await upsert({
							traceId,
							spanId: deterministicSpanId(traceId, "reply", line.uuid ?? `${line.requestId}@${ts}`),
							parentSpanId: turnSpanId,
							kind: "reply",
							name: "reply",
							startedAt: ts,
							endedAt: ts,
							outputSummary: text.data.text.slice(0, MAX_OUTPUT),
						});
					}
					const tool = toolUseBlock.safeParse(block);
					if (!tool.success) continue;
					await upsert({
						traceId,
						spanId: deterministicSpanId(traceId, "tool", tool.data.id),
						parentSpanId: turnSpanId,
						kind: "tool",
						name: `tool/${tool.data.name}`,
						startedAt: ts,
						toolName: tool.data.name,
						inputSummary: summarizeToolInput(tool.data.input),
						attributes: { tool_use_id: tool.data.id },
					});
					const command = tool.data.name === "Bash" ? bashInput.safeParse(tool.data.input) : null;
					if (command?.success && launchesCodex(command.data.command)) {
						recordCodexLaunch({
							apiKeyId,
							traceId,
							spanId: deterministicSpanId(traceId, "tool", tool.data.id),
							startedAt: ts,
						});
					}
				}
				continue;
			}

			if (line.type === "user") {
				let hadToolResult = false;
				for (const block of content) {
					const result = toolResultBlock.safeParse(block);
					if (!result.success) continue;
					hadToolResult = true;
					const size = JSON.stringify(result.data.content ?? "").length;
					await upsert({
						traceId,
						spanId: deterministicSpanId(traceId, "tool", result.data.tool_use_id),
						kind: "tool",
						name: "tool",
						startedAt: ts,
						endedAt: ts,
						outputSize: size,
						outputSummary: outputText(result.data.content),
						status: result.data.is_error ? "error" : "ok",
						attributes: { tool_use_id: result.data.tool_use_id },
					});
				}

				if (!hadToolResult && !line.isMeta && !line.isSidechain) {
					const text = promptText(line.message);
					const spanId = deterministicSpanId(traceId, "prompt", line.promptId ?? line.uuid ?? ts);
					const isLaterText = (promptTextAt.get(spanId) ?? "~") <= ts;
					if (text) {
						if (!isLaterText) promptTextAt.set(spanId, ts);
						await upsert({
							traceId,
							spanId,
							kind: "prompt",
							name: "prompt",
							startedAt: ts,
							endedAt: ts,
							inputSummary: isLaterText ? null : text.slice(0, MAX_SUMMARY),
							attributes: {
								prompt_id: line.promptId,
								prompt_length: isLaterText ? null : text.length,
							},
						});
						const title = titleFromPrompt(text);
						if (title) await provider.setTraceTitle(traceId, title, "prompt");
					}
				}
				continue;
			}

			if (line.type === "system" && line.subtype === "compact_boundary") {
				await upsert({
					traceId,
					spanId: deterministicSpanId(traceId, "compaction", line.uuid ?? ts),
					kind: "compaction",
					name: "compaction",
					startedAt: ts,
					endedAt: ts,
				});
			}
		} catch (err) {
			skip(`line at ${event.file}:${event.offset}`, err);
		}
	}

	for (const w of subagents.values()) {
		try {
			await upsert({
				traceId: w.traceId,
				spanId: deterministicSpanId(w.traceId, "subagent", w.agentId),
				kind: "subagent",
				name: `subagent/${w.agentId}`,
				startedAt: w.start,
				endedAt: w.end,
				inputSummary: w.prompt?.slice(0, MAX_SUMMARY) ?? null,
				attributes: { agent_id: w.agentId },
			});
		} catch (err) {
			skip(`subagent ${w.agentId}`, err);
		}
	}

	for (const t of titles) {
		try {
			if (!allowed.has(t.traceId)) {
				const existing = await provider.getTrace(t.traceId);
				allowed.set(t.traceId, existing !== null && canWriteTrace(existing, apiKeyId));
			}
			if (allowed.get(t.traceId)) await provider.setTraceTitle(t.traceId, t.title, t.source);
		} catch (err) {
			skip(`title of ${t.traceId}`, err);
		}
	}

	for (const traceId of touched) await provider.recomputeTraceTotals(traceId);
	if (failed > 0) log.warn("Claude Code parser skipped {failed} lines", { failed });
	return { spans, traces: touched.size, rejected };
};
