export type ToolCategory = "read" | "write" | "exec" | "other";

export const TOOL_CATEGORIES: ToolCategory[] = ["read", "write", "exec", "other"];

export const TOOL_CATEGORY_LABELS: Record<ToolCategory, string> = {
	read: "Read",
	write: "Write",
	exec: "Exec",
	other: "Other",
};

const BY_NAME: Record<string, ToolCategory> = {
	read: "read",
	read_file: "read",
	view: "read",
	glob: "read",
	grep: "read",
	find: "read",
	ls: "read",
	list: "read",
	list_dir: "read",
	lsp: "read",
	webfetch: "read",
	websearch: "read",
	web_search: "read",
	codesearch: "read",
	write: "write",
	edit: "write",
	multiedit: "write",
	notebookedit: "write",
	apply_patch: "write",
	patch: "write",
	bash: "exec",
	shell: "exec",
	exec_command: "exec",
	local_shell: "exec",
	write_stdin: "exec",
	repl: "exec",
	monitor: "exec",
	agent: "exec",
	task: "exec",
	skill: "exec",
};

/** Groups tool names from Claude Code, Codex, pi and OpenCode into what they do to the workspace. */
export function toolCategory(name: string | null): ToolCategory {
	if (!name) return "other";
	return BY_NAME[name.toLowerCase()] ?? "other";
}

export const TOOL_CATEGORY_COLORS: Record<"light" | "dark", Record<ToolCategory, string>> = {
	dark: { read: "#85b7eb", write: "#5dcaa5", exec: "#d4a843", other: "#9a9a9f" },
	light: { read: "#2f78c4", write: "#1f9a73", exec: "#a87a12", other: "#7a7a80" },
};
