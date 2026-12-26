import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Trash2 } from "lucide-react";
import { useState } from "react";
import { api } from "../api";
import { EmptyState } from "../components/empty-state";
import { PageHeader } from "../components/page-header";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "../components/ui/select";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "../components/ui/table";
import { relativeTime } from "../lib/utils";

const PAGE_SIZE = 20;
const ALL = "__all__";

export function SessionsPage() {
	const queryClient = useQueryClient();
	const [page, setPage] = useState(0);
	const [statusFilter, setStatusFilter] = useState(ALL);
	const [expandedId, setExpandedId] = useState<string | null>(null);

	const sessionsQuery = useQuery({
		queryKey: ["sessions", "list", statusFilter, page],
		queryFn: () =>
			api.listSessions({
				status: statusFilter !== ALL ? statusFilter : undefined,
				limit: PAGE_SIZE,
				offset: page * PAGE_SIZE,
			}),
	});

	const detailQuery = useQuery({
		queryKey: ["sessions", "detail", expandedId],
		queryFn: () => {
			if (!expandedId) throw new Error("unreachable");
			return api.getSession(expandedId);
		},
		enabled: expandedId !== null,
	});

	const deleteMutation = useMutation({
		mutationFn: (id: string) => api.deleteSession(id),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: ["sessions"] });
			queryClient.invalidateQueries({ queryKey: ["stats"] });
			setExpandedId(null);
		},
	});

	function handleStatusChange(value: string) {
		setStatusFilter(value);
		setPage(0);
	}

	const sessions = sessionsQuery.data?.sessions ?? [];
	const total = sessionsQuery.data?.total ?? 0;
	const totalPages = Math.ceil(total / PAGE_SIZE);

	return (
		<>
			<PageHeader
				title="Sessions"
				meta={sessionsQuery.data && `${total} ${total === 1 ? "session" : "sessions"}`}
				actions={
					<Select value={statusFilter} onValueChange={handleStatusChange}>
						<SelectTrigger className="w-32" aria-label="Status">
							<SelectValue placeholder="Any status" />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value={ALL}>Any status</SelectItem>
							<SelectItem value="active">Active</SelectItem>
							<SelectItem value="ended">Ended</SelectItem>
						</SelectContent>
					</Select>
				}
			/>

			{sessionsQuery.isLoading ? (
				<p className="text-sm text-muted-foreground">Loading...</p>
			) : sessions.length === 0 ? (
				<EmptyState
					title="No sessions captured yet"
					hint="Sessions appear once an agent reports through the HUSK hooks."
				/>
			) : (
				<>
					<div className="rounded-lg border bg-card">
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead className="w-[30px]" />
									<TableHead>Project</TableHead>
									<TableHead>Status</TableHead>
									<TableHead>Observations</TableHead>
									<TableHead>Summary</TableHead>
									<TableHead>Started</TableHead>
									<TableHead className="w-[50px]" />
								</TableRow>
							</TableHeader>
							<TableBody>
								{sessions.map((s) => (
									<>
										<TableRow key={s.id}>
											<TableCell>
												<Button
													size="icon"
													variant="ghost"
													className="h-6 w-6"
													aria-label={expandedId === s.id ? "Collapse" : "Expand"}
													onClick={() => setExpandedId(expandedId === s.id ? null : s.id)}
												>
													{expandedId === s.id ? (
														<ChevronUp className="h-4 w-4" />
													) : (
														<ChevronDown className="h-4 w-4" />
													)}
												</Button>
											</TableCell>
											<TableCell className="max-w-[200px] truncate font-medium">
												{s.project ?? "\u2014"}
											</TableCell>
											<TableCell>
												<Badge variant={s.status === "active" ? "default" : "outline"}>
													{s.status}
												</Badge>
											</TableCell>
											<TableCell className="tabular-nums text-muted-foreground">
												{s.observation_count}
											</TableCell>
											<TableCell className="max-w-[300px] truncate text-muted-foreground">
												{s.summary ?? "\u2014"}
											</TableCell>
											<TableCell className="whitespace-nowrap text-muted-foreground">
												{relativeTime(s.started_at)}
											</TableCell>
											<TableCell>
												<Button
													size="icon"
													variant="ghost"
													className="h-7 w-7"
													aria-label="Delete session"
													disabled={deleteMutation.isPending}
													onClick={() => deleteMutation.mutate(s.id)}
												>
													<Trash2 className="h-4 w-4" />
												</Button>
											</TableCell>
										</TableRow>
										{expandedId === s.id && (
											<TableRow key={`${s.id}-detail`}>
												<TableCell colSpan={7} className="bg-muted/40 p-4">
													{detailQuery.isLoading ? (
														<p className="text-sm text-muted-foreground">Loading observations...</p>
													) : detailQuery.data?.observations.length === 0 ? (
														<p className="text-sm text-muted-foreground">No observations.</p>
													) : (
														<div className="space-y-2">
															<p className="text-xs font-medium text-muted-foreground">
																Observations
															</p>
															<div className="max-h-80 space-y-1 overflow-y-auto">
																{detailQuery.data?.observations.map((o) => (
																	<div
																		key={o.id}
																		className="flex items-start gap-2 rounded-md border bg-card px-3 py-1.5 text-sm"
																	>
																		<Badge variant="outline" className="shrink-0">
																			{o.event}
																		</Badge>
																		{o.tool_name && (
																			<Badge variant="secondary" className="shrink-0">
																				{o.tool_name}
																			</Badge>
																		)}
																		<span className="truncate text-muted-foreground">
																			{o.content.slice(0, 200)}
																		</span>
																		<span className="ml-auto shrink-0 text-xs text-muted-foreground">
																			{relativeTime(o.created_at)}
																		</span>
																	</div>
																))}
															</div>
														</div>
													)}
												</TableCell>
											</TableRow>
										)}
									</>
								))}
							</TableBody>
						</Table>
					</div>

					{totalPages > 1 && (
						<div className="mt-3 flex items-center justify-center gap-2">
							<Button
								size="sm"
								variant="outline"
								aria-label="Previous page"
								disabled={page === 0}
								onClick={() => setPage((p) => p - 1)}
							>
								<ChevronLeft className="h-4 w-4" />
							</Button>
							<span className="text-xs tabular-nums text-muted-foreground">
								Page {page + 1} of {totalPages}
							</span>
							<Button
								size="sm"
								variant="outline"
								aria-label="Next page"
								disabled={page >= totalPages - 1}
								onClick={() => setPage((p) => p + 1)}
							>
								<ChevronRight className="h-4 w-4" />
							</Button>
						</div>
					)}
				</>
			)}
		</>
	);
}
