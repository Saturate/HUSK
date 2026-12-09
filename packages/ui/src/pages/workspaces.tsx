import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronUp, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { api } from "../api";
import { EmptyState } from "../components/empty-state";
import { PageHeader } from "../components/page-header";
import { Button } from "../components/ui/button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "../components/ui/table";
import { relativeTime } from "../lib/utils";

export function WorkspacesPage() {
	const queryClient = useQueryClient();
	const [expandedId, setExpandedId] = useState<string | null>(null);
	const [newName, setNewName] = useState("");
	const [assignRemote, setAssignRemote] = useState("");
	const [assignWorkspaceId, setAssignWorkspaceId] = useState<string | null>(null);

	const workspacesQuery = useQuery({
		queryKey: ["workspaces"],
		queryFn: () => api.listWorkspaces(),
	});

	const filtersQuery = useQuery({
		queryKey: ["filters"],
		queryFn: () => api.getFilters(),
	});

	const detailQuery = useQuery({
		queryKey: ["workspaces", "detail", expandedId],
		queryFn: () => {
			if (!expandedId) throw new Error("unreachable");
			return api.getWorkspace(expandedId);
		},
		enabled: expandedId !== null,
	});

	const createMutation = useMutation({
		mutationFn: (name: string) => api.createWorkspace(name),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: ["workspaces"] });
			setNewName("");
		},
	});

	const deleteMutation = useMutation({
		mutationFn: (id: string) => api.deleteWorkspace(id),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: ["workspaces"] });
			queryClient.invalidateQueries({ queryKey: ["stats"] });
			setExpandedId(null);
		},
	});

	const assignMutation = useMutation({
		mutationFn: ({ workspaceId, gitRemote }: { workspaceId: string; gitRemote: string }) =>
			api.assignProjectToWorkspace(workspaceId, gitRemote),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: ["workspaces"] });
			setAssignRemote("");
			setAssignWorkspaceId(null);
		},
	});

	const removeMutation = useMutation({
		mutationFn: ({ workspaceId, gitRemote }: { workspaceId: string; gitRemote: string }) =>
			api.removeProjectFromWorkspace(workspaceId, gitRemote),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: ["workspaces"] });
		},
	});

	const autoDetectQuery = useQuery({
		queryKey: ["workspace-auto-detect"],
		queryFn: () => api.getWorkspaceAutoDetect(),
	});

	const autoDetectMutation = useMutation({
		mutationFn: (enabled: boolean) => api.setWorkspaceAutoDetect(enabled),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: ["workspace-auto-detect"] });
		},
	});

	const workspaces = workspacesQuery.data?.workspaces ?? [];
	const projects = filtersQuery.data?.projects ?? [];
	const autoDetectEnabled = autoDetectQuery.data?.enabled ?? true;

	return (
		<>
			<PageHeader
				title="Workspaces"
				meta={workspacesQuery.data && String(workspaces.length)}
				actions={
					<Dialog>
						<DialogTrigger asChild>
							<Button size="sm">
								<Plus className="h-4 w-4" /> New workspace
							</Button>
						</DialogTrigger>
						<DialogContent>
							<DialogHeader>
								<DialogTitle>Create Workspace</DialogTitle>
								<DialogDescription>
									Group related projects so memories can be shared across them.
								</DialogDescription>
							</DialogHeader>
							<div className="space-y-2">
								<Label htmlFor="ws-name">Name</Label>
								<Input
									id="ws-name"
									placeholder="e.g. client-a"
									value={newName}
									onChange={(e) => setNewName(e.target.value)}
								/>
							</div>
							<DialogFooter>
								<DialogClose asChild>
									<Button variant="ghost">Cancel</Button>
								</DialogClose>
								<DialogClose asChild>
									<Button
										disabled={!newName.trim() || createMutation.isPending}
										onClick={() => createMutation.mutate(newName.trim())}
									>
										Create
									</Button>
								</DialogClose>
							</DialogFooter>
						</DialogContent>
					</Dialog>
				}
			/>

			<div className="mb-4 flex items-center justify-between gap-4 rounded-lg border bg-card px-4 py-3">
				<div>
					<p className="text-sm font-medium">Auto-detect workspaces</p>
					<p className="text-xs text-muted-foreground">
						Infer the workspace from the git remote's organisation, so github.com/my-org/* becomes
						"my-org".
					</p>
				</div>
				<Button
					size="sm"
					variant={autoDetectEnabled ? "default" : "outline"}
					disabled={autoDetectMutation.isPending}
					onClick={() => autoDetectMutation.mutate(!autoDetectEnabled)}
				>
					{autoDetectEnabled ? "Enabled" : "Disabled"}
				</Button>
			</div>

			{workspacesQuery.isLoading ? (
				<p className="text-sm text-muted-foreground">Loading...</p>
			) : workspaces.length === 0 ? (
				<EmptyState
					title="No workspaces yet"
					hint="Create one to group related projects so their memories are shared."
				/>
			) : (
				<div className="rounded-lg border bg-card">
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead className="w-[30px]" />
								<TableHead>Name</TableHead>
								<TableHead>Projects</TableHead>
								<TableHead>Created</TableHead>
								<TableHead className="w-[50px]" />
							</TableRow>
						</TableHeader>
						<TableBody>
							{workspaces.map((ws) => (
								<>
									<TableRow key={ws.id}>
										<TableCell>
											<Button
												size="icon"
												variant="ghost"
												className="h-6 w-6"
												onClick={() => setExpandedId(expandedId === ws.id ? null : ws.id)}
											>
												{expandedId === ws.id ? (
													<ChevronUp className="h-4 w-4" />
												) : (
													<ChevronDown className="h-4 w-4" />
												)}
											</Button>
										</TableCell>
										<TableCell className="font-medium">{ws.name}</TableCell>
										<TableCell className="tabular-nums text-muted-foreground">
											{ws.project_count}
										</TableCell>
										<TableCell className="whitespace-nowrap text-muted-foreground">
											{relativeTime(ws.created_at)}
										</TableCell>
										<TableCell>
											<Button
												size="icon"
												variant="ghost"
												aria-label="Delete workspace"
												disabled={deleteMutation.isPending}
												onClick={() => deleteMutation.mutate(ws.id)}
											>
												<Trash2 className="h-4 w-4" />
											</Button>
										</TableCell>
									</TableRow>
									{expandedId === ws.id && (
										<TableRow key={`${ws.id}-detail`}>
											<TableCell colSpan={5} className="bg-muted/40 p-4">
												{detailQuery.isLoading ? (
													<p className="text-sm text-muted-foreground">Loading...</p>
												) : (
													<div className="space-y-3">
														<div className="flex items-center justify-between">
															<p className="text-xs font-medium text-muted-foreground">
																Assigned projects
															</p>
															<Dialog
																open={assignWorkspaceId === ws.id}
																onOpenChange={(open) => setAssignWorkspaceId(open ? ws.id : null)}
															>
																<DialogTrigger asChild>
																	<Button size="sm" variant="outline">
																		<Plus className="h-3.5 w-3.5" /> Assign project
																	</Button>
																</DialogTrigger>
																<DialogContent>
																	<DialogHeader>
																		<DialogTitle>Assign Project</DialogTitle>
																		<DialogDescription>
																			Add a project to "{ws.name}".
																		</DialogDescription>
																	</DialogHeader>
																	<div className="space-y-2">
																		<Label>Project</Label>
																		<Input
																			placeholder="Search projects..."
																			value={assignRemote}
																			onChange={(e) => setAssignRemote(e.target.value)}
																		/>
																		{assignRemote && (
																			<div className="max-h-40 overflow-y-auto rounded-md border">
																				{projects
																					.filter((p) =>
																						p.toLowerCase().includes(assignRemote.toLowerCase()),
																					)
																					.map((p) => (
																						<button
																							key={p}
																							type="button"
																							className={`w-full px-3 py-1.5 text-left text-sm hover:bg-accent ${p === assignRemote ? "bg-accent font-medium" : ""}`}
																							onClick={() => setAssignRemote(p)}
																						>
																							{p}
																						</button>
																					))}
																			</div>
																		)}
																	</div>
																	<DialogFooter>
																		<DialogClose asChild>
																			<Button variant="ghost">Cancel</Button>
																		</DialogClose>
																		<DialogClose asChild>
																			<Button
																				disabled={!assignRemote || assignMutation.isPending}
																				onClick={() =>
																					assignMutation.mutate({
																						workspaceId: ws.id,
																						gitRemote: assignRemote,
																					})
																				}
																			>
																				Assign
																			</Button>
																		</DialogClose>
																	</DialogFooter>
																</DialogContent>
															</Dialog>
														</div>
														{(detailQuery.data?.projects ?? []).length === 0 ? (
															<p className="text-sm text-muted-foreground">No projects assigned.</p>
														) : (
															<div className="space-y-1">
																{detailQuery.data?.projects.map((remote) => (
																	<div
																		key={remote}
																		className="flex items-center justify-between rounded-md border bg-card px-3 py-1.5 text-sm"
																	>
																		<span className="truncate font-mono text-xs text-muted-foreground">
																			{remote}
																		</span>
																		<Button
																			size="icon"
																			variant="ghost"
																			className="h-6 w-6 shrink-0"
																			disabled={removeMutation.isPending}
																			onClick={() =>
																				removeMutation.mutate({
																					workspaceId: ws.id,
																					gitRemote: remote,
																				})
																			}
																		>
																			<Trash2 className="h-3 w-3" />
																		</Button>
																	</div>
																))}
															</div>
														)}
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
			)}
		</>
	);
}
