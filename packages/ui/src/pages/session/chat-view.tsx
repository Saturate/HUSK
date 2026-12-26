import type { SessionEvent } from "@husk/contracts";
import {
	Bot,
	ChevronDown,
	ChevronRight,
	ChevronUp,
	ChevronsDown,
	ChevronsUp,
	Minimize2,
	Search,
	TriangleAlert,
	Wrench,
} from "lucide-react";
import {
	type ReactNode,
	createContext,
	memo,
	useCallback,
	useContext,
	useDeferredValue,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useSearchParams } from "react-router";
import { Input } from "../../components/ui/input";
import {
	type ChatItem,
	type Exchange,
	IDLE_GAP_MS,
	type Stats,
	buildConversation,
	eventEnd,
	eventStart,
	findMatches,
	locateSpan,
	maxParallel,
} from "../../lib/conversation";
import { formatCost, formatTokens } from "../../lib/format";
import { type Inline, parseMarkdown } from "../../lib/markdown";
import { isHarnessText } from "../../lib/prompt-text";
import { formatElapsed } from "../../lib/sessions";
import { TOOL_CATEGORY_COLORS, toolCategory } from "../../lib/tool-category";
import { cn } from "../../lib/utils";
import { STATUS, useColorMode } from "../../lib/viz/palette";
import { ChatMinimap } from "./chat-minimap";
import { SpanBody } from "./span-body";

const LONG_TEXT = 1200;

interface ChatActions {
	traceId: string;
	setOpen: (key: string, open: boolean) => void;
}

interface OpenState {
	chosen: Map<string, boolean>;
	forced: string[];
}

const ActionsContext = createContext<ChatActions | null>(null);
const QueryContext = createContext("");
const OpenContext = createContext<OpenState>({ chosen: new Map(), forced: [] });

function useActions(): ChatActions {
	const value = useContext(ActionsContext);
	if (!value) throw new Error("ChatView context missing");
	return value;
}

function useIsOpen(key: string): [boolean, () => void] {
	const { chosen, forced } = useContext(OpenContext);
	const { setOpen } = useActions();
	const isOpen = chosen.get(key) ?? forced.includes(key);
	return [isOpen, () => setOpen(key, !isOpen)];
}

const CURRENT_MATCH = [
	"rounded-md",
	"ring-2",
	"ring-yellow-400/80",
	"ring-offset-2",
	"ring-offset-background",
];

function time(ms: number): string {
	return new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

function Highlight({ text }: { text: string }) {
	const needle = useContext(QueryContext).trim().toLowerCase();
	if (!needle) return <>{text}</>;
	const parts: ReactNode[] = [];
	const lower = text.toLowerCase();
	let from = 0;
	let at = lower.indexOf(needle);
	while (at !== -1) {
		parts.push(text.slice(from, at));
		parts.push(
			<mark key={at} className="rounded-sm bg-yellow-300/70 text-inherit dark:bg-yellow-500/40">
				{text.slice(at, at + needle.length)}
			</mark>,
		);
		from = at + needle.length;
		at = lower.indexOf(needle, from);
	}
	parts.push(text.slice(from));
	return <>{parts}</>;
}

function InlineView({ nodes }: { nodes: Inline[] }) {
	return (
		<>
			{nodes.map((n, i) => {
				const key = `${i}-${n.type}`;
				switch (n.type) {
					case "text":
						return <Highlight key={key} text={n.text} />;
					case "code":
						return (
							<code key={key} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]">
								<Highlight text={n.text} />
							</code>
						);
					case "strong":
						return (
							<strong key={key} className="font-semibold">
								<InlineView nodes={n.children} />
							</strong>
						);
					case "em":
						return (
							<em key={key}>
								<InlineView nodes={n.children} />
							</em>
						);
					case "link":
						return (
							<a
								key={key}
								href={n.href}
								target="_blank"
								rel="noreferrer noopener"
								className="underline underline-offset-2"
							>
								<InlineView nodes={n.children} />
							</a>
						);
				}
			})}
		</>
	);
}

const HEADING_SIZE = ["text-base", "text-base", "text-sm", "text-sm", "text-sm", "text-sm"];

function MarkdownView({ source }: { source: string }) {
	const blocks = useMemo(() => parseMarkdown(source), [source]);
	return (
		<div className="space-y-2 text-sm leading-relaxed">
			{blocks.map((b, i) => {
				const key = `${i}-${b.type}`;
				switch (b.type) {
					case "heading":
						return (
							<p key={key} className={cn("font-semibold", HEADING_SIZE[b.level - 1])}>
								<InlineView nodes={b.children} />
							</p>
						);
					case "paragraph":
						return (
							<p key={key} className="whitespace-pre-wrap break-words">
								<InlineView nodes={b.children} />
							</p>
						);
					case "code":
						return (
							<pre
								key={key}
								className="overflow-x-auto rounded-md bg-muted/60 p-2.5 font-mono text-xs"
							>
								<Highlight text={b.text} />
							</pre>
						);
					case "list": {
						const List = b.ordered ? "ol" : "ul";
						return (
							<List
								key={key}
								className={cn("space-y-0.5 pl-5", b.ordered ? "list-decimal" : "list-disc")}
							>
								{b.items.map((item, j) => (
									// biome-ignore lint/suspicious/noArrayIndexKey: list items have no identity beyond position
									<li key={j}>
										<InlineView nodes={item} />
									</li>
								))}
							</List>
						);
					}
					case "quote":
						return (
							<blockquote key={key} className="border-l-2 pl-3 text-muted-foreground">
								<InlineView nodes={b.children} />
							</blockquote>
						);
					case "table":
						return (
							<div key={key} className="overflow-x-auto">
								<table className="text-xs">
									<thead>
										<tr className="border-b">
											{b.head.map((c, j) => (
												// biome-ignore lint/suspicious/noArrayIndexKey: columns are positional
												<th key={j} className="px-2 py-1 text-left font-medium">
													<InlineView nodes={c} />
												</th>
											))}
										</tr>
									</thead>
									<tbody>
										{b.rows.map((row, r) => (
											// biome-ignore lint/suspicious/noArrayIndexKey: rows are positional
											<tr key={r} className="border-b last:border-b-0">
												{row.map((c, j) => (
													// biome-ignore lint/suspicious/noArrayIndexKey: columns are positional
													<td key={j} className="px-2 py-1 align-top">
														<InlineView nodes={c} />
													</td>
												))}
											</tr>
										))}
									</tbody>
								</table>
							</div>
						);
					case "rule":
						return <hr key={key} />;
				}
			})}
		</div>
	);
}

function Anchor({
	spanId,
	children,
	className,
}: { spanId: string; children: ReactNode; className?: string }) {
	return (
		<div data-span-id={spanId} className={className}>
			{children}
		</div>
	);
}

function LongText({
	text,
	mono = false,
	markdown = false,
}: {
	text: string;
	mono?: boolean;
	markdown?: boolean;
}) {
	const [expanded, setExpanded] = useState(false);
	const query = useContext(QueryContext);
	const long = text.length > LONG_TEXT;
	const shown = long && !expanded && !query ? `${text.slice(0, LONG_TEXT)}…` : text;
	return (
		<>
			{markdown ? (
				<MarkdownView source={shown} />
			) : (
				<div
					className={cn(
						"whitespace-pre-wrap break-words text-sm leading-relaxed",
						mono && "font-mono text-xs",
					)}
				>
					<Highlight text={shown} />
				</div>
			)}
			{long && !query && (
				<button
					type="button"
					onClick={() => setExpanded(!expanded)}
					className="mt-1 text-xs text-muted-foreground hover:text-foreground"
				>
					{expanded ? "Show less" : `Show all ${Math.round(text.length / 1000)}K characters`}
				</button>
			)}
		</>
	);
}

function StatsLine({ stats, className }: { stats: Stats; className?: string }) {
	const parts = [
		`${stats.turns} ${stats.turns === 1 ? "turn" : "turns"}`,
		stats.tools > 0 ? `${stats.tools} tools` : null,
		stats.costUsd > 0 ? formatCost(stats.costUsd) : null,
		stats.durationMs > 0 ? formatElapsed(stats.durationMs) : null,
		stats.contextPeak > 0 ? `${formatTokens(stats.contextPeak)} context` : null,
	].filter(Boolean);
	return (
		<div
			className={cn("flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground", className)}
		>
			<span>{parts.join(" · ")}</span>
			{stats.errors > 0 && (
				<span className="inline-flex items-center gap-1" style={{ color: STATUS.critical }}>
					<TriangleAlert aria-hidden className="h-3 w-3" />
					{stats.errors} {stats.errors === 1 ? "error" : "errors"}
				</span>
			)}
		</div>
	);
}

const CHIP = "rounded border px-1.5 py-px font-mono text-[10px] tabular-nums text-muted-foreground";

function modelName(model: string): string {
	return model.replace(/^claude-/, "").replace(/-\d{8}$/, "");
}

function ReplyMeta({ turn }: { turn: SessionEvent | null }) {
	if (!turn) return null;
	const ms = turn.ended_at ? eventEnd(turn) - eventStart(turn) : 0;
	const chips = [
		turn.model ? modelName(turn.model) : null,
		ms > 0 ? formatElapsed(ms) : null,
		turn.output_tokens ? `${formatTokens(turn.output_tokens)} out` : null,
		turn.cost_usd ? formatCost(turn.cost_usd) : null,
	].filter((c): c is string => c !== null);
	if (chips.length === 0) return null;
	return (
		<div className="mt-1 flex flex-wrap gap-1" aria-label="Turn details">
			{chips.map((c) => (
				<span key={c} className={CHIP}>
					{c}
				</span>
			))}
		</div>
	);
}

function GapLine({ ms }: { ms: number }) {
	return (
		<div className="my-3 flex items-center gap-3 text-[11px] text-muted-foreground">
			<span className="h-px flex-1 border-t border-dashed" />
			idle {formatElapsed(ms)}
			<span className="h-px flex-1 border-t border-dashed" />
		</div>
	);
}

function ToolRow({ event }: { event: SessionEvent }) {
	const { traceId } = useActions();
	const barColor = TOOL_CATEGORY_COLORS[useColorMode()][toolCategory(event.tool_name)];
	const [open, setOpen] = useState(false);
	const error = event.status === "error";
	const duration =
		event.duration_ms ?? (event.ended_at ? eventEnd(event) - eventStart(event) : null);
	return (
		<Anchor spanId={event.span_id}>
			<button
				type="button"
				onClick={() => setOpen(!open)}
				aria-expanded={open}
				className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-xs hover:bg-muted/50"
				style={{ boxShadow: `inset 3px 0 0 ${barColor}` }}
			>
				{open ? (
					<ChevronDown aria-hidden className="h-3 w-3 shrink-0 text-muted-foreground" />
				) : (
					<ChevronRight aria-hidden className="h-3 w-3 shrink-0 text-muted-foreground" />
				)}
				<span className="shrink-0 font-medium">{event.tool_name ?? event.name}</span>
				<span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">
					<Highlight text={event.input_preview ?? ""} />
				</span>
				{error && (
					<span
						className="inline-flex shrink-0 items-center gap-1 font-medium"
						style={{ color: STATUS.critical }}
					>
						<TriangleAlert aria-hidden className="h-3 w-3" />
						failed{event.exit_code !== null ? ` (${event.exit_code})` : ""}
					</span>
				)}
				{duration !== null && duration > 0 && (
					<span className="shrink-0 tabular-nums text-muted-foreground">
						{formatElapsed(duration)}
					</span>
				)}
			</button>
			{open && (
				<div className="ml-5 border-l">
					<SpanBody traceId={traceId} spanId={event.span_id} />
				</div>
			)}
		</Anchor>
	);
}

function ToolRun({ itemKey, events }: { itemKey: string; events: SessionEvent[] }) {
	const [open, toggle] = useIsOpen(itemKey);
	if (events.length === 1 && events[0]) {
		return (
			<div className="rounded-md border border-dashed">
				<ToolRow event={events[0]} />
			</div>
		);
	}
	const counts = new Map<string, number>();
	for (const e of events) {
		const name = e.tool_name ?? e.name;
		counts.set(name, (counts.get(name) ?? 0) + 1);
	}
	const summary = [...counts.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, 4)
		.map(([name, n]) => (n > 1 ? `${name} ×${n}` : name))
		.join(", ");
	const errors = events.filter((e) => e.status === "error").length;
	const parallel = maxParallel(events);
	return (
		<div className="rounded-md border border-dashed">
			<button
				type="button"
				onClick={toggle}
				aria-expanded={open}
				className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-xs hover:bg-muted/50"
			>
				{open ? (
					<ChevronDown aria-hidden className="h-3 w-3 text-muted-foreground" />
				) : (
					<ChevronRight aria-hidden className="h-3 w-3 text-muted-foreground" />
				)}
				<Wrench aria-hidden className="h-3 w-3 text-muted-foreground" />
				<span className="font-medium">{events.length} tool calls</span>
				<span className="min-w-0 flex-1 truncate text-muted-foreground">{summary}</span>
				{parallel > 1 && (
					<span className={CHIP} title={`Up to ${parallel} calls ran at the same time`}>
						{parallel} parallel
					</span>
				)}
				{errors > 0 && (
					<span
						className="inline-flex items-center gap-1 font-medium"
						style={{ color: STATUS.critical }}
					>
						<TriangleAlert aria-hidden className="h-3 w-3" />
						{errors} failed
					</span>
				)}
			</button>
			{open && (
				<div className="border-t py-1">
					{events.map((e) => (
						<ToolRow key={e.span_id} event={e} />
					))}
				</div>
			)}
		</div>
	);
}

function SubagentCard({ item }: { item: Extract<ChatItem, { type: "subagent" }> }) {
	const [open, toggle] = useIsOpen(item.key);
	const name = item.event.name.replace(/^subagent\//, "");
	return (
		<Anchor spanId={item.event.span_id} className="rounded-md border bg-muted/20">
			<button
				type="button"
				onClick={toggle}
				aria-expanded={open}
				className="flex w-full items-start gap-2 px-3 py-2 text-left"
			>
				{open ? (
					<ChevronDown aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
				) : (
					<ChevronRight aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
				)}
				<Bot aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
				<div className="min-w-0 flex-1">
					<div className="text-xs font-medium">Subagent {name}</div>
					{item.event.text && (
						<div className="line-clamp-2 text-xs text-muted-foreground">
							<Highlight text={item.event.text} />
						</div>
					)}
					<StatsLine stats={item.stats} className="mt-1" />
				</div>
			</button>
			{open && (
				<div className="space-y-2 border-t px-3 py-3">
					<Items items={item.children} />
				</div>
			)}
		</Anchor>
	);
}

function Compaction({ event }: { event: SessionEvent }) {
	const [open, setOpen] = useState(false);
	return (
		<Anchor spanId={event.span_id}>
			<button
				type="button"
				onClick={() => setOpen(!open)}
				aria-expanded={open}
				className="flex w-full items-center gap-3 py-1 text-[11px] text-muted-foreground hover:text-foreground"
			>
				<span className="h-px flex-1 border-t" />
				<Minimize2 aria-hidden className="h-3 w-3" />
				Context compacted at {time(eventStart(event))}
				<span className="h-px flex-1 border-t" />
			</button>
			{open && event.text && (
				<div className="rounded-md bg-muted/40 p-3">
					<LongText text={event.text} />
				</div>
			)}
		</Anchor>
	);
}

function Items({ items }: { items: ChatItem[] }) {
	return (
		<>
			{items.map((item) => {
				switch (item.type) {
					case "reply":
						return (
							<Anchor key={item.key} spanId={item.event.span_id} className="px-1">
								<LongText text={item.event.text ?? ""} markdown />
								<ReplyMeta turn={item.turn} />
							</Anchor>
						);
					case "tools":
						return <ToolRun key={item.key} itemKey={item.key} events={item.events} />;
					case "subagent":
						return <SubagentCard key={item.key} item={item} />;
					case "compaction":
						return <Compaction key={item.key} event={item.event} />;
					case "gap":
						return <GapLine key={item.key} ms={item.ms} />;
					case "event":
						return (
							<div key={item.key} className="px-1 text-xs text-muted-foreground">
								{item.event.kind}: {item.event.name}
							</div>
						);
				}
			})}
		</>
	);
}

function PromptBubble({ prompt }: { prompt: SessionEvent }) {
	const text = prompt.text ?? "";
	const injected = isHarnessText(text);
	return (
		<Anchor spanId={prompt.span_id} className="mb-3 flex justify-end">
			<div
				className={cn(
					"max-w-[85%] rounded-lg border px-3 py-2",
					injected ? "border-dashed text-muted-foreground" : "bg-muted/60",
				)}
			>
				<div className="mb-0.5 text-[11px] text-muted-foreground">
					{injected ? "Sent by the harness" : "You"} · {time(eventStart(prompt))}
				</div>
				<LongText text={text} mono={injected} />
			</div>
		</Anchor>
	);
}

const ExchangeBlock = memo(function ExchangeBlock({ exchange }: { exchange: Exchange }) {
	return (
		<section
			className="pb-6"
			style={{ contentVisibility: "auto", containIntrinsicSize: "auto 480px" }}
		>
			{exchange.gapBeforeMs > IDLE_GAP_MS && <GapLine ms={exchange.gapBeforeMs} />}
			{exchange.prompt && <PromptBubble prompt={exchange.prompt} />}
			<div className="space-y-2">
				<Items items={exchange.items} />
			</div>
			{exchange.stats.turns + exchange.stats.tools > 0 && (
				<StatsLine stats={exchange.stats} className="mt-2 border-t pt-1.5" />
			)}
		</section>
	);
});

export function ChatView({ traceId, events }: { traceId: string; events: SessionEvent[] }) {
	const exchanges = useMemo(() => buildConversation(events), [events]);
	const [query, setQuery] = useState("");
	const [index, setIndex] = useState(0);
	const [chosen, setChosen] = useState<Map<string, boolean>>(new Map());
	const [jumps, setJumps] = useState(0);
	const inputRef = useRef<HTMLInputElement>(null);
	const deferredQuery = useDeferredValue(query);
	const matches = useMemo(() => findMatches(exchanges, deferredQuery), [exchanges, deferredQuery]);
	const searchHit = matches.length > 0 ? (matches[index % matches.length] ?? null) : null;
	const [params, setParams] = useSearchParams();
	const jumpTo = useCallback(
		(spanId: string) => {
			setQuery("");
			setJumps((n) => n + 1);
			setParams(
				(prev) => {
					const next = new URLSearchParams(prev);
					next.set("span", spanId);
					return next;
				},
				{ replace: true },
			);
		},
		[setParams],
	);
	const jumpId = params.get("span");
	const jump = useMemo(() => (jumpId ? locateSpan(exchanges, jumpId) : null), [exchanges, jumpId]);
	const current = searchHit ?? jump;
	const setOpen = useCallback(
		(key: string, open: boolean) => setChosen((prev) => new Map(prev).set(key, open)),
		[],
	);
	const actions = useMemo(() => ({ traceId, setOpen }), [traceId, setOpen]);
	const forced = current?.containers;
	const openState = useMemo(() => ({ chosen, forced: forced ?? [] }), [chosen, forced]);
	const targetId = current?.spanId;
	const fromSearch = searchHit !== null;
	const target = useMemo(
		() => (targetId ? { spanId: targetId, fromSearch, visit: fromSearch ? index : jumps } : null),
		[targetId, fromSearch, index, jumps],
	);
	const [shownTarget, setShownTarget] = useState(target);
	if (target !== shownTarget) {
		setShownTarget(target);
		setChosen((prev) => new Map([...prev].filter(([key, open]) => open || !forced?.includes(key))));
	}

	useEffect(() => {
		function onKey(e: KeyboardEvent) {
			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
				e.preventDefault();
				inputRef.current?.focus();
				inputRef.current?.select();
			}
		}
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);

	useEffect(() => {
		if (!target) return;
		let marked: Element | null = null;
		const behavior = target.fromSearch ? "smooth" : "auto";
		let settle = 0;
		const id = requestAnimationFrame(() => {
			marked = document.querySelector(`[data-span-id="${CSS.escape(target.spanId)}"]`);
			marked?.classList.add(...CURRENT_MATCH);
			marked?.scrollIntoView({ block: "center", behavior });
			settle = requestAnimationFrame(() => marked?.scrollIntoView({ block: "center", behavior }));
		});
		return () => {
			cancelAnimationFrame(id);
			cancelAnimationFrame(settle);
			marked?.classList.remove(...CURRENT_MATCH);
		};
	}, [target]);

	const bottomRef = useRef<HTMLDivElement>(null);
	const topRef = useRef<HTMLDivElement>(null);

	function step(delta: number) {
		if (matches.length === 0) return;
		setIndex((i) => (i + delta + matches.length) % matches.length);
	}

	return (
		<ActionsContext.Provider value={actions}>
			<QueryContext.Provider value={deferredQuery}>
				<OpenContext.Provider value={openState}>
					<div className="sticky top-0 z-10 -mx-1 mb-4 bg-background/95 px-1 pt-2 backdrop-blur">
						<div className="mb-2 flex items-center gap-2">
							<div className="relative w-full max-w-sm">
								<Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
								<Input
									ref={inputRef}
									type="search"
									value={query}
									onChange={(e) => {
										setQuery(e.target.value);
										setIndex(0);
									}}
									onKeyDown={(e) => {
										if (e.key === "Enter") {
											e.preventDefault();
											step(e.shiftKey ? -1 : 1);
										}
									}}
									placeholder="Find in session (⌘F)"
									aria-label="Find in session"
									className="pl-8"
								/>
							</div>
							{query.trim() && (
								<>
									<span className="text-xs tabular-nums text-muted-foreground" aria-live="polite">
										{matches.length === 0
											? "No matches"
											: `${(index % matches.length) + 1} of ${matches.length}`}
									</span>
									<button
										type="button"
										aria-label="Previous match"
										onClick={() => step(-1)}
										className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
									>
										<ChevronUp className="h-4 w-4" />
									</button>
									<button
										type="button"
										aria-label="Next match"
										onClick={() => step(1)}
										className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
									>
										<ChevronDown className="h-4 w-4" />
									</button>
								</>
							)}
							<span className="ml-auto text-xs text-muted-foreground">
								{exchanges.filter((e) => e.prompt && !isHarnessText(e.prompt.text ?? "")).length}{" "}
								prompts
							</span>
						</div>
						<ChatMinimap exchanges={exchanges} onJump={jumpTo} />
					</div>
					<div ref={topRef} />
					<div className="mx-auto max-w-4xl">
						{exchanges.length === 0 ? (
							<p className="text-sm text-muted-foreground">
								Nothing recorded for this session yet.
							</p>
						) : (
							exchanges.map((ex) => <ExchangeBlock key={ex.key} exchange={ex} />)
						)}
					</div>
					<div ref={bottomRef} />
					{exchanges.length > 1 && (
						<div className="pointer-events-none sticky bottom-4 flex justify-end">
							<div className="pointer-events-auto flex flex-col overflow-hidden rounded-md border bg-popover shadow-sm">
								<button
									type="button"
									aria-label="Scroll to the first prompt"
									title="First prompt"
									onClick={() => topRef.current?.scrollIntoView({ block: "start" })}
									className="p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
								>
									<ChevronsUp className="h-4 w-4" />
								</button>
								<button
									type="button"
									aria-label="Scroll to the latest reply"
									title="Latest"
									onClick={() => bottomRef.current?.scrollIntoView({ block: "end" })}
									className="border-t p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
								>
									<ChevronsDown className="h-4 w-4" />
								</button>
							</div>
						</div>
					)}
				</OpenContext.Provider>
			</QueryContext.Provider>
		</ActionsContext.Provider>
	);
}
