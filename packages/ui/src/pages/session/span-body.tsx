import { useQuery } from "@tanstack/react-query";
import { api } from "../../api";
import { SpanDetailPanel } from "../../components/span-detail-panel";

interface SpanRef {
	traceId: string;
	spanId: string;
}

function useSessionSpan({ traceId, spanId }: SpanRef) {
	return useQuery({
		queryKey: ["session-span", traceId, spanId],
		queryFn: () => api.getSessionSpan(traceId, spanId),
		staleTime: Number.POSITIVE_INFINITY,
	});
}

/** Everything recorded for one span: times, ids, token split, input, output and attributes. */
export function SpanDetails(ref: SpanRef) {
	const { data, isLoading } = useSessionSpan(ref);
	if (isLoading) return <p className="px-3 py-2 text-xs text-muted-foreground">Loading...</p>;
	if (!data) return <p className="px-3 py-2 text-xs text-destructive">Could not load this span.</p>;
	return (
		<div className="max-w-3xl px-3 py-3">
			<SpanDetailPanel span={data} />
		</div>
	);
}

/** Full input and output of one span, loaded when it is opened. */
export function SpanBody(ref: SpanRef) {
	const { data, isLoading, error } = useSessionSpan(ref);
	if (isLoading) return <p className="px-3 py-2 text-xs text-muted-foreground">Loading...</p>;
	if (error || !data) {
		return <p className="px-3 py-2 text-xs text-destructive">Could not load this call.</p>;
	}
	return (
		<div className="space-y-2 px-3 py-2">
			{data.input_summary && <Block label="Input" text={data.input_summary} />}
			{data.output_summary ? (
				<Block label="Output" text={data.output_summary} />
			) : (
				<p className="text-xs text-muted-foreground">No output recorded.</p>
			)}
			{data.exit_code !== null && (
				<p className="text-xs text-muted-foreground">Exit code {data.exit_code}</p>
			)}
		</div>
	);
}

function Block({ label, text }: { label: string; text: string }) {
	return (
		<div>
			<div className="mb-1 text-[11px] uppercase tracking-wide text-muted-foreground">{label}</div>
			<pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/50 p-2 font-mono text-xs">
				{text}
			</pre>
		</div>
	);
}
