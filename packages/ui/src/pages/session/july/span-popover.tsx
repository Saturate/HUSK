import type { SessionEvent } from "@husk/contracts";
import { formatCost, formatTokens } from "../../../lib/format";
import { formatElapsed } from "../../../lib/sessions";
import type { SpanTime } from "../../../lib/span-layout";
import { STATUS } from "../../../lib/viz/palette";
import { SpanBody } from "../span-body";

function clock(t: number): string {
	return new Date(t).toLocaleTimeString(undefined, {
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	});
}

export function SpanTooltip({
	event: e,
	time,
	x,
	y,
}: {
	event: SessionEvent;
	time: SpanTime;
	x: number;
	y: number;
}) {
	const dur = time.end - time.start;
	const context = (e.input_tokens ?? 0) + (e.cache_read_tokens ?? 0) + (e.cache_create_tokens ?? 0);
	return (
		<div
			className="pointer-events-none absolute z-20 max-w-sm rounded-md border bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-md"
			style={{ left: x + 14, top: y + 14 }}
		>
			<div className="font-medium">
				{e.kind} · {e.tool_name ?? e.name}
				{e.status === "error" && <span style={{ color: STATUS.critical }}> · failed</span>}
			</div>
			<div className="text-muted-foreground">
				{clock(time.start)} ·{" "}
				{dur > 0 ? `${time.estimated ? "~" : ""}${formatElapsed(dur)}` : "instant"}
				{e.cost_usd ? ` · ${formatCost(e.cost_usd)}` : ""}
				{context > 0 ? ` · ${formatTokens(context)} context` : ""}
			</div>
			{(e.input_preview || e.text) && (
				<div className="mt-1 line-clamp-3 font-mono text-[11px] text-muted-foreground">
					{e.input_preview ?? e.text}
				</div>
			)}
		</div>
	);
}

export function SpanPanel({
	traceId,
	event: e,
	time,
	onClose,
}: {
	traceId: string;
	event: SessionEvent;
	time: SpanTime;
	onClose: () => void;
}) {
	const dur = time.end - time.start;
	return (
		<div className="mt-3 rounded-lg border">
			<div className="flex items-center justify-between gap-3 border-b px-3 py-2 text-sm">
				<span className="min-w-0 truncate font-medium">
					{e.kind} · {e.tool_name ?? e.name}{" "}
					<span className="font-normal text-muted-foreground">
						{clock(time.start)}
						{dur > 0 ? ` · ${time.estimated ? "~" : ""}${formatElapsed(dur)}` : ""}
						{e.cost_usd ? ` · ${formatCost(e.cost_usd)}` : ""}
					</span>
				</span>
				<button
					type="button"
					onClick={onClose}
					className="shrink-0 text-xs text-muted-foreground hover:text-foreground"
				>
					Close
				</button>
			</div>
			{e.text && (
				<p className="max-h-80 overflow-auto whitespace-pre-wrap px-3 py-2 text-sm">{e.text}</p>
			)}
			{e.kind === "tool" && <SpanBody traceId={traceId} spanId={e.span_id} />}
		</div>
	);
}
