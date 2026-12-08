const AGENT_LABELS: Record<string, string> = {
	"claude-code": "Claude Code",
	codex: "Codex",
	opencode: "OpenCode",
	pi: "pi",
};

export function agentLabel(agentType: string): string {
	return AGENT_LABELS[agentType] ?? agentType;
}

const SOURCE_LABELS: Record<string, string> = {
	"claude-code": "Claude Code transcripts",
	"claude-code-history": "Claude Code prompt history",
	"claude-code-statusline": "Claude Code status line",
	"claude-code-tool-results": "Claude Code tool outputs",
	"claude-code-file-history": "Claude Code file history",
	"claude-code-sessions": "Claude Code session info",
	"claude-code-todos": "Claude Code todos",
	"claude-code-plans": "Claude Code plans",
	"claude-code-tasks": "Claude Code tasks",
	codex: "Codex rollouts",
	opencode: "OpenCode sessions",
	pi: "pi sessions",
};

export function sourceLabel(source: string): string {
	const base = source.endsWith("-line") ? source.slice(0, -"-line".length) : null;
	if (base !== null && SOURCE_LABELS[base]) return `${SOURCE_LABELS[base]}, oversized lines`;
	return SOURCE_LABELS[source] ?? source;
}

const WINDOW_LABELS: Record<string, string> = {
	five_hour: "5-hour window",
	seven_day: "Weekly",
	spend: "Spend limit",
};

export function rateWindowLabel(window: string): string {
	return WINDOW_LABELS[window] ?? window;
}
