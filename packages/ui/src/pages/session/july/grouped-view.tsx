import type { SessionEvent } from "@husk/contracts";
import { ChevronDown, ChevronRight, TriangleAlert } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { type Stats, statsOf, subagentOwners } from "../../../lib/conversation";
import { formatCost, formatTokens } from "../../../lib/format";
import { promptLine } from "../../../lib/prompt-text";
import { formatElapsed } from "../../../lib/sessions";
import { type SpanTime, spanTimes } from "../../../lib/span-layout";
import { cn } from "../../../lib/utils";
import { STATUS } from "../../../lib/viz/palette";
import { SpanBody } from "../span-body";
import { spanLabel, useKindColors } from "./canvas-kit";

interface Group {
	key: string;
	title: string;
	events: SessionEvent[];
	stats: Stats;
}

function clock(t: number): string {
	return new Date(t).toLocaleTimeString(undefined, {
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	});
}

function firstLine(text: string | null, fallback: string): string {
	return (
		text
			?.split("\n")
			.find((l) => l.trim())
			?.trim() ?? fallback
	);
}

function StatsText({ stats }: { stats: Stats }) {
	return (
		<span className="flex shrink-0 items-center gap-2 text-xs tabular-nums text-muted-foreground">
			<span>
				{stats.turns} turns · {stats.tools} tools · {formatCost(stats.costUsd)} ·{" "}
				{formatElapsed(stats.durationMs)}
			</span>
			{stats.errors > 0 && (
				<span className="inline-flex items-center gap-1" style={{ color: STATUS.critical }}>
					<TriangleAlert aria-hidden className="h-3 w-3" />
					{stats.errors}
				</span>
			)}
		</span>
	);
}

function Row({
	event: e,
	time,
	maxMs,
	traceId,
}: {
	event: SessionEvent;
	time: SpanTime | undefined;
	maxMs: number;
	traceId: string;
}) {
	const colorOf = useKindColors();
	const [open, setOpen] = useState(false);
	const dur = time ? time.end - time.start : 0;
	const tokens = (e.input_tokens ?? 0) + (e.cache_read_tokens ?? 0) + (e.cache_create_tokens ?? 0);
	const canOpen = e.kind === "tool" || ((e.text?.length ?? 0) > 120 && e.kind !== "turn");
	const content = (
		<>
			<span className="w-16 shrink-0 tabular-nums text-muted-foreground">
				{time ? clock(time.start) : ""}
			</span>
			<span className="inline-flex w-20 shrink-0 items-center gap-1.5 text-muted-foreground">
				<span aria-hidden className="h-2 w-2 rounded-sm" style={{ background: colorOf(e) }} />
				{e.kind}
			</span>
			<span className={cn("min-w-0 flex-1 truncate", e.kind === "tool" && "font-mono")}>
				{e.status === "error" && <span style={{ color: STATUS.critical }}>failed · </span>}
				{e.kind === "turn"
					? `${e.model?.replace(/^claude-/, "") ?? ""} · ${formatTokens(tokens)} context`
					: spanLabel(e)}
			</span>
			<span className="hidden w-28 shrink-0 items-center gap-1.5 sm:flex">
				<span className="h-1.5 flex-1 rounded-full bg-muted">
					<span
						className="block h-1.5 rounded-full"
						style={{
							width: `${Math.min(100, (dur / Math.max(1, maxMs)) * 100)}%`,
							background: colorOf(e),
							opacity: time?.estimated ? 0.6 : 1,
						}}
					/>
				</span>
			</span>
			<span className="w-14 shrink-0 text-right tabular-nums text-muted-foreground">
				{dur >= 1000 ? `${time?.estimated ? "~" : ""}${formatElapsed(dur)}` : ""}
			</span>
			<span className="w-14 shrink-0 text-right tabular-nums">
				{e.cost_usd ? formatCost(e.cost_usd) : ""}
			</span>
		</>
	);
	return (
		<div className="border-b last:border-b-0">
			{canOpen ? (
				<button
					type="button"
					aria-expanded={open}
					onClick={() => setOpen(!open)}
					className="flex w-full items-center gap-2 px-3 py-1 text-left text-xs hover:bg-muted/40"
				>
					{content}
				</button>
			) : (
				<div className="flex items-center gap-2 px-3 py-1 text-xs">{content}</div>
			)}
			{open && e.kind === "tool" && <SpanBody traceId={traceId} spanId={e.span_id} />}
			{open && e.kind !== "tool" && e.text && (
				<p className="whitespace-pre-wrap px-3 pb-2 pl-[11.5rem] text-xs">{e.text}</p>
			)}
		</div>
	);
}

function Section({
	title,
	meta,
	defaultOpen = false,
	children,
}: {
	title: ReactNode;
	meta?: ReactNode;
	defaultOpen?: boolean;
	children: ReactNode;
}) {
	const [open, setOpen] = useState(defaultOpen);
	return (
		<div className="rounded-lg border">
			<button
				type="button"
				aria-expanded={open}
				onClick={() => setOpen(!open)}
				className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-muted/30"
			>
				{open ? (
					<ChevronDown aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
				) : (
					<ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
				)}
				<span className="min-w-0 flex-1 truncate font-medium">{title}</span>
				{meta}
			</button>
			{open && <div className="border-t">{children}</div>}
		</div>
	);
}

function GroupRows({
	group,
	times,
	traceId,
}: { group: Group; times: Map<string, SpanTime>; traceId: string }) {
	const maxMs = Math.max(
		1,
		...group.events.map((e) => {
			const t = times.get(e.span_id);
			return t ? t.end - t.start : 0;
		}),
	);
	return (
		<>
			{group.events.map((e) => (
				<Row
					key={e.span_id}
					event={e}
					time={times.get(e.span_id)}
					maxMs={maxMs}
					traceId={traceId}
				/>
			))}
		</>
	);
}

export function GroupedView({
	traceId,
	events,
	notificationCount,
}: {
	traceId: string;
	events: SessionEvent[];
	notificationCount: number;
}) {
	const times = useMemo(() => spanTimes(events), [events]);
	const { prompts, subagents, mainStats } = useMemo(() => {
		const owners = subagentOwners(events);
		const main: SessionEvent[] = [];
		const bySub = new Map<string, SessionEvent[]>();
		for (const e of events) {
			const o = owners.get(e.span_id) ?? null;
			if (o === null) main.push(e);
			else {
				const list = bySub.get(o);
				if (list) list.push(e);
				else bySub.set(o, [e]);
			}
		}
		const prompts: Group[] = [];
		for (const e of main) {
			if (e.kind === "prompt" || prompts.length === 0) {
				prompts.push({
					key: e.span_id,
					title:
						e.kind === "prompt"
							? promptLine(e.text) || "(empty prompt)"
							: "Before the first prompt",
					events: [],
					stats: statsOf([]),
				});
			}
			prompts[prompts.length - 1]?.events.push(e);
		}
		for (const g of prompts) g.stats = statsOf(g.events);
		const subagents: Group[] = events
			.filter((e) => e.kind === "subagent")
			.map((s) => {
				const own = bySub.get(s.span_id) ?? [];
				return {
					key: s.span_id,
					title: firstLine(s.text, s.name.replace(/^subagent\//, "")),
					events: own,
					stats: statsOf([s, ...own]),
				};
			});
		return { prompts, subagents, mainStats: statsOf(main) };
	}, [events]);

	return (
		<div className="space-y-3">
			{notificationCount > 0 && (
				<Section
					title={<span className="text-muted-foreground">Setup</span>}
					meta={<span className="text-xs text-muted-foreground">{notificationCount} notices</span>}
				>
					<p className="px-3 py-2 text-xs text-muted-foreground">
						{notificationCount} startup notices (hooks registered, plugins loaded, MCP servers
						connected) are stored with this session and left out of every view.
					</p>
				</Section>
			)}
			<Section title="Main thread" meta={<StatsText stats={mainStats} />} defaultOpen>
				<div className="space-y-2 p-2">
					{prompts.map((g, i) => (
						<Section
							key={g.key}
							defaultOpen={prompts.length <= 3 && i === 0}
							title={<span className="font-normal">{g.title}</span>}
							meta={<StatsText stats={g.stats} />}
						>
							<GroupRows group={g} times={times} traceId={traceId} />
						</Section>
					))}
				</div>
			</Section>
			{subagents.map((g) => (
				<Section
					key={g.key}
					title={
						<>
							<span className="text-muted-foreground">Subagent · </span>
							<span className="font-normal">{g.title}</span>
						</>
					}
					meta={<StatsText stats={g.stats} />}
				>
					<GroupRows group={g} times={times} traceId={traceId} />
				</Section>
			))}
		</div>
	);
}
