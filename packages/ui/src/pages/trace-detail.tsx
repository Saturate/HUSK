import type { SessionDetail } from "@husk/contracts";
import { useQuery } from "@tanstack/react-query";
import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useState } from "react";
import { useParams, useSearchParams } from "react-router";
import { api } from "../api";
import { RefreshNotice } from "../components/refresh-notice";
import { type Design, useDesign } from "../lib/design";
import { cn } from "../lib/utils";
import { ChatView } from "./session/chat-view";
import { FlameView } from "./session/july/flame-view";
import { GroupedView } from "./session/july/grouped-view";
import { WaterfallView } from "./session/july/waterfall-view";
import { SessionHeader } from "./session/session-header";
import { SessionRail } from "./session/session-rail";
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
			render: (p) => <TimelineView events={p.detail.events} />,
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

const RAIL_KEY = "husk-session-rail";

function readRailOpen(): boolean {
	try {
		return localStorage.getItem(RAIL_KEY) !== "closed";
	} catch {
		return true;
	}
}

function writeRailOpen(open: boolean) {
	try {
		localStorage.setItem(RAIL_KEY, open ? "open" : "closed");
	} catch {}
}

function DetailSkeleton() {
	return (
		<div aria-busy="true" aria-label="Loading session" className="animate-pulse">
			<div className="mb-2 h-6 w-1/3 rounded bg-muted" />
			<div className="mb-4 h-3 w-1/2 rounded bg-muted" />
			<div className="mb-5 h-16 rounded-lg bg-muted/70" />
			<div className="mb-4 h-8 w-64 rounded bg-muted/70" />
			<div className="space-y-3">
				<div className="ml-auto h-12 w-2/3 rounded-lg bg-muted/60" />
				<div className="h-24 rounded-lg bg-muted/50" />
				<div className="h-8 rounded-lg bg-muted/40" />
			</div>
		</div>
	);
}

function DetailBody({ traceId }: { traceId: string }) {
	const { design } = useDesign();
	const [params, setParams] = useSearchParams();
	const views = VIEWS[design];
	const first = views[0];
	const view = views.find((v) => v.id === params.get("view")) ?? first;

	const query = useQuery({
		queryKey: ["session-detail", traceId],
		queryFn: () => api.getSessionDetail(traceId),
		refetchInterval: (q) => (q.state.data?.session.status === "active" ? 15_000 : false),
	});

	if (query.isLoading) return <DetailSkeleton />;
	if (!query.data || !view || !first) {
		return (
			<p className="text-sm text-destructive">
				{query.error instanceof Error ? query.error.message : "Session not found."}
			</p>
		);
	}

	const detail = query.data;
	const show = (v: ViewDef) =>
		setParams(
			(prev) => {
				const next = new URLSearchParams(prev);
				if (v.id === first.id) next.delete("view");
				else next.set("view", v.id);
				return next;
			},
			{ replace: true },
		);

	return (
		<>
			{query.isRefetchError && <RefreshNotice />}
			<SessionHeader detail={detail} />
			<div role="tablist" aria-label="Session view" className="mb-4 flex gap-1 border-b">
				{views.map((v) => (
					<button
						key={v.id}
						type="button"
						role="tab"
						id={`session-tab-${v.id}`}
						aria-selected={view.id === v.id}
						aria-controls="session-view"
						tabIndex={view.id === v.id ? 0 : -1}
						onClick={() => show(v)}
						onKeyDown={(e) => {
							const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
							const next = views[(views.indexOf(v) + step + views.length) % views.length];
							if (step === 0 || !next) return;
							show(next);
							document.getElementById(`session-tab-${next.id}`)?.focus();
						}}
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
			<div id="session-view" role="tabpanel" aria-labelledby={`session-tab-${view.id}`}>
				{view.render({ traceId, detail })}
			</div>
		</>
	);
}

export function TraceDetailPage() {
	const { traceId } = useParams<{ traceId: string }>();
	const [railOpen, setRailOpen] = useState(() => readRailOpen());
	function toggleRail() {
		setRailOpen((open) => {
			writeRailOpen(!open);
			return !open;
		});
	}
	if (!traceId) return <p className="p-6 text-sm text-destructive">Missing session id.</p>;

	return (
		<div className="flex h-full min-h-0">
			{railOpen && (
				<aside className="hidden w-72 shrink-0 border-r bg-sidebar md:block">
					<SessionRail activeTraceId={traceId} />
				</aside>
			)}
			<div className="min-w-0 flex-1 overflow-y-auto px-6 pb-6 pt-3">
				<button
					type="button"
					onClick={toggleRail}
					aria-label={railOpen ? "Hide session list" : "Show session list"}
					title={railOpen ? "Hide session list" : "Show session list"}
					className="mb-1 hidden rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground md:inline-flex"
				>
					{railOpen ? (
						<PanelLeftClose className="h-4 w-4" />
					) : (
						<PanelLeftOpen className="h-4 w-4" />
					)}
				</button>
				<DetailBody key={traceId} traceId={traceId} />
			</div>
		</div>
	);
}
