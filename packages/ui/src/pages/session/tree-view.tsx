import type { SessionEvent } from "@husk/contracts";
import { ChevronDown, ChevronRight, TriangleAlert } from "lucide-react";
import { useMemo, useState } from "react";
import { formatCost, formatTokens } from "../../lib/format";
import { isHarnessText, promptLine } from "../../lib/prompt-text";
import { type TreeNode, buildSessionTree, subtreeCost } from "../../lib/session-tree";
import { formatElapsed } from "../../lib/sessions";
import { type Bar, timelineModel } from "../../lib/timeline";
import { cn } from "../../lib/utils";
import { STATUS } from "../../lib/viz/palette";
import { SpanBody } from "./span-body";

function kindLabel(e: SessionEvent): string {
	return e.kind === "prompt" && isHarnessText(e.text ?? "") ? "harness" : e.kind;
}

function label(e: SessionEvent): string {
	if (e.kind === "prompt") return promptLine(e.text);
	if (e.kind === "reply") return (e.text ?? "").split("\n")[0] ?? "";
	if (e.kind === "tool") return e.input_preview ?? "";
	if (e.kind === "subagent") return e.name.replace(/^subagent\//, "");
	return e.model?.replace(/^claude-/, "") ?? "";
}

interface RowProps {
	node: TreeNode;
	depth: number;
	bars: Map<string, Bar>;
	traceId: string;
}

function Row({ node, depth, bars, traceId }: RowProps) {
	const [open, setOpen] = useState(false);
	const [details, setDetails] = useState(false);
	const e = node.event;
	const bar = bars.get(e.span_id);
	const dur = bar ? bar.end - bar.start : null;
	const tokens = (e.input_tokens ?? 0) + (e.output_tokens ?? 0);
	const cost = subtreeCost(node);
	const hasKids = node.children.length > 0;
	const canOpen = e.kind === "tool";
	return (
		<>
			<div className="grid grid-cols-[minmax(0,1fr)_5rem_5rem_5rem] items-center border-b text-xs last:border-b-0 hover:bg-muted/40">
				<div
					className="flex min-w-0 items-center gap-1.5 py-1 pr-2"
					style={{ paddingLeft: depth * 16 + 8 }}
				>
					{hasKids ? (
						<button
							type="button"
							aria-label={open ? "Collapse" : "Expand"}
							aria-expanded={open}
							onClick={() => setOpen(!open)}
							className="text-muted-foreground hover:text-foreground"
						>
							{open ? (
								<ChevronDown className="h-3.5 w-3.5" />
							) : (
								<ChevronRight className="h-3.5 w-3.5" />
							)}
						</button>
					) : (
						<span className="inline-block w-3.5" />
					)}
					<span className="w-16 shrink-0 text-muted-foreground">{kindLabel(e)}</span>
					{e.tool_name && <span className="shrink-0 font-medium">{e.tool_name}</span>}
					{canOpen ? (
						<button
							type="button"
							onClick={() => setDetails(!details)}
							className="min-w-0 truncate text-left font-mono text-muted-foreground hover:text-foreground"
						>
							{label(e)}
						</button>
					) : (
						<span className="min-w-0 truncate">{label(e)}</span>
					)}
					{hasKids && (
						<span className="shrink-0 text-muted-foreground">({node.children.length})</span>
					)}
					{e.status === "error" && (
						<TriangleAlert
							aria-label="failed"
							className="h-3 w-3 shrink-0"
							style={{ color: STATUS.critical }}
						/>
					)}
				</div>
				<div
					className={cn(
						"pr-3 text-right tabular-nums text-muted-foreground",
						bar?.estimated && "italic",
					)}
				>
					{dur !== null && dur > 0 ? `${bar?.estimated ? "~" : ""}${formatElapsed(dur)}` : ""}
				</div>
				<div className="pr-3 text-right tabular-nums text-muted-foreground">
					{tokens > 0 ? formatTokens(tokens) : ""}
				</div>
				<div className="pr-3 text-right tabular-nums">{cost > 0 ? formatCost(cost) : ""}</div>
			</div>
			{details && (
				<div className="border-b" style={{ paddingLeft: depth * 16 + 32 }}>
					<SpanBody traceId={traceId} spanId={e.span_id} />
				</div>
			)}
			{open &&
				node.children.map((c) => (
					<Row key={c.event.span_id} node={c} depth={depth + 1} bars={bars} traceId={traceId} />
				))}
		</>
	);
}

export function TreeView({ traceId, events }: { traceId: string; events: SessionEvent[] }) {
	const tree = useMemo(() => buildSessionTree(events), [events]);
	const bars = useMemo(
		() => new Map(timelineModel(events).bars.map((b) => [b.event.span_id, b])),
		[events],
	);
	return (
		<div className="rounded-lg border">
			<div className="grid grid-cols-[minmax(0,1fr)_5rem_5rem_5rem] border-b bg-muted/40 text-[11px] font-medium text-muted-foreground">
				<div className="px-3 py-1.5">Span</div>
				<div className="py-1.5 pr-3 text-right">Duration</div>
				<div className="py-1.5 pr-3 text-right">Tokens</div>
				<div className="py-1.5 pr-3 text-right">Cost</div>
			</div>
			{tree.map((n) => (
				<Row key={n.event.span_id} node={n} depth={0} bars={bars} traceId={traceId} />
			))}
		</div>
	);
}
