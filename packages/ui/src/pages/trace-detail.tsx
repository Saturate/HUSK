import type { SessionDetail } from "@husk/contracts";
import { useQuery } from "@tanstack/react-query";
import { useParams, useSearchParams } from "react-router";
import { api } from "../api";
import { type Design, useDesign } from "../lib/design";
import { cn } from "../lib/utils";
import { ChatView } from "./session/chat-view";
import { FlameView } from "./session/july/flame-view";
import { GroupedView } from "./session/july/grouped-view";
import { WaterfallView } from "./session/july/waterfall-view";
import { SessionHeader } from "./session/session-header";
import { TimelineView } from "./session/timeline-view";
import { TreeView } from "./session/tree-view";

interface ViewProps {
	traceId: string;
	detail: SessionDetail;
}

interface ViewDef {
	id: string;
	label: string;
	render: (p: ViewProps) => React.ReactNode;
}

const VIEWS: Record<Design, ViewDef[]> = {
	new: [
		{
			id: "chat",
			label: "Chat",
			render: (p) => <ChatView traceId={p.traceId} events={p.detail.events} />,
		},
		{
			id: "timeline",
			label: "Timeline",
			render: (p) => <TimelineView traceId={p.traceId} events={p.detail.events} />,
		},
		{
			id: "tree",
			label: "Tree",
			render: (p) => <TreeView traceId={p.traceId} events={p.detail.events} />,
		},
	],
	july: [
		{
			id: "grouped",
			label: "Grouped",
			render: (p) => (
				<GroupedView
					traceId={p.traceId}
					events={p.detail.events}
					notificationCount={p.detail.notification_count}
				/>
			),
		},
		{
			id: "timeline",
			label: "Timeline",
			render: (p) => <WaterfallView traceId={p.traceId} events={p.detail.events} />,
		},
		{
			id: "flame",
			label: "Flamechart",
			render: (p) => <FlameView traceId={p.traceId} events={p.detail.events} />,
		},
	],
};

export function TraceDetailPage() {
	const { traceId } = useParams<{ traceId: string }>();
	const { design } = useDesign();
	const [params, setParams] = useSearchParams();
	const views = VIEWS[design];
	const first = views[0];
	const view = views.find((v) => v.id === params.get("view")) ?? first;

	const query = useQuery({
		queryKey: ["session-detail", traceId],
		queryFn: () => {
			if (!traceId) throw new Error("Missing session id");
			return api.getSessionDetail(traceId);
		},
		enabled: !!traceId,
		refetchInterval: (q) => (q.state.data?.session.status === "active" ? 15_000 : false),
	});

	if (query.isLoading) return <p className="text-sm text-muted-foreground">Loading session...</p>;
	if (query.error || !query.data || !traceId || !view || !first) {
		return (
			<p className="text-sm text-destructive">
				{query.error instanceof Error ? query.error.message : "Session not found."}
			</p>
		);
	}

	const detail = query.data;

	return (
		<>
			<SessionHeader session={detail.session} notificationCount={detail.notification_count} />
			<div role="tablist" aria-label="Session view" className="mb-4 flex gap-1 border-b">
				{views.map((v) => (
					<button
						key={v.id}
						type="button"
						role="tab"
						aria-selected={view.id === v.id}
						onClick={() =>
							setParams(
								(prev) => {
									const next = new URLSearchParams(prev);
									if (v.id === first.id) next.delete("view");
									else next.set("view", v.id);
									return next;
								},
								{ replace: true },
							)
						}
						className={cn(
							"-mb-px border-b-2 px-3 py-1.5 text-sm",
							view.id === v.id
								? "border-primary font-medium text-foreground"
								: "border-transparent text-muted-foreground hover:text-foreground",
						)}
					>
						{v.label}
					</button>
				))}
			</div>
			{view.render({ traceId, detail })}
		</>
	);
}
