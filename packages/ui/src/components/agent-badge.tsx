import { agentLabel } from "../lib/agents";
import { Badge } from "./ui/badge";

export function AgentBadge({ agentType }: { agentType: string | null }) {
	if (!agentType) return <span className="text-sm text-muted-foreground">-</span>;
	return (
		<Badge variant="outline" className="whitespace-nowrap text-xs font-medium">
			{agentLabel(agentType)}
		</Badge>
	);
}
