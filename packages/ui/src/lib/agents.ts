const AGENT_LABELS: Record<string, string> = {
	"claude-code": "Claude Code",
	codex: "Codex",
	opencode: "OpenCode",
	pi: "pi",
};

export function agentLabel(agentType: string): string {
	return AGENT_LABELS[agentType] ?? agentType;
}
