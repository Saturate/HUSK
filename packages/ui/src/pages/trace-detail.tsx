import { useQuery } from "@tanstack/react-query";
import { useParams, useSearchParams } from "react-router";
import { api } from "../api";
import { useDesign } from "../lib/design";
import { cn } from "../lib/utils";
import { ChatView } from "./session/chat-view";
import { SessionHeader } from "./session/session-header";
import { TimelineView } from "./session/timeline-view";
import { TreeView } from "./session/tree-view";

const NEW_VIEWS = ["chat", "timeline", "tree"] as const;
type NewView = (typeof NEW_VIEWS)[number];
const VIEW_LABELS: Record<NewView, string> = { chat: "Chat", timeline: "Timeline", tree: "Tree" };

function isNewView(v: string | null): v is NewView {
	return NEW_VIEWS.some((x) => x === v);
}

export function TraceDetailPage() {
	const { traceId } = useParams<{ traceId: string }>();
	const { design } = useDesign();
	const [params, setParams] = useSearchParams();
	const viewParam = params.get("view");
	const view: NewView = isNewView(viewParam) ? viewParam : "chat";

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
	if (query.error || !query.data || !traceId) {
		return (
			<p className="text-sm text-destructive">
				{query.error instanceof Error ? query.error.message : "Session not found."}
			</p>
		);
	}

	const { session, events, notification_count } = query.data;

	return (
		<>
			<SessionHeader session={session} notificationCount={notification_count} />
			{design === "july" ? null : (
				<>
					<div role="tablist" aria-label="Session view" className="mb-4 flex gap-1 border-b">
						{NEW_VIEWS.map((v) => (
							<button
								key={v}
								type="button"
								role="tab"
								aria-selected={view === v}
								onClick={() =>
									setParams(
										(prev) => {
											const next = new URLSearchParams(prev);
											if (v === "chat") next.delete("view");
											else next.set("view", v);
											return next;
										},
										{ replace: true },
									)
								}
								className={cn(
									"-mb-px border-b-2 px-3 py-1.5 text-sm",
									view === v
										? "border-primary font-medium text-foreground"
										: "border-transparent text-muted-foreground hover:text-foreground",
								)}
							>
								{VIEW_LABELS[v]}
							</button>
						))}
					</div>
					{view === "chat" && <ChatView traceId={traceId} events={events} />}
					{view === "timeline" && <TimelineView traceId={traceId} events={events} />}
					{view === "tree" && <TreeView traceId={traceId} events={events} />}
				</>
			)}
		</>
	);
}
