import { useQuery } from "@tanstack/react-query";
import { api } from "../../api";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "../../components/ui/card";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "../../components/ui/table";
import { relativeTime } from "../../lib/utils";

export function RecentMemoriesCard() {
	const { data, isLoading, isLoadingError } = useQuery({
		queryKey: ["memories", "recent"],
		queryFn: () => api.listMemories({ limit: 5 }),
	});

	const memories = data?.memories ?? [];

	if (isLoading) return null;

	return (
		<Card>
			<CardHeader>
				<CardTitle>Recent memories</CardTitle>
				<CardDescription>Last 5 memories stored across all projects.</CardDescription>
			</CardHeader>
			<CardContent className="px-0 pb-2">
				{isLoadingError ? (
					<p className="px-4 pb-4 text-sm text-destructive">Could not load memories.</p>
				) : memories.length === 0 ? (
					<p className="px-4 pb-4 text-sm text-muted-foreground">No memories yet.</p>
				) : (
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>Summary</TableHead>
								<TableHead>Project</TableHead>
								<TableHead>Scope</TableHead>
								<TableHead>Created</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{memories.map((m) => (
								<TableRow key={m.id}>
									<TableCell className="max-w-xs truncate font-medium">{m.summary}</TableCell>
									<TableCell className="text-muted-foreground">{m.git_remote ?? "—"}</TableCell>
									<TableCell>{m.scope}</TableCell>
									<TableCell className="whitespace-nowrap text-muted-foreground">
										{relativeTime(m.created_at)}
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				)}
			</CardContent>
		</Card>
	);
}
