const HARNESS_TEXT =
	/^\s*(<(task-notification|command-|local-command|system-reminder|bash-|artifact-content-)|# AGENTS\.md instructions)/;

export function isHarnessText(text: string): boolean {
	return HARNESS_TEXT.test(text);
}

function tag(text: string, name: string): string | null {
	const inner = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1]?.trim();
	return inner || null;
}

export function promptLine(text: string | null): string {
	if (!text) return "";
	if (/^\s*<task-notification>/.test(text)) {
		return tag(text, "summary") ?? "Background task update";
	}
	const command = /^\s*<command-/.test(text) ? tag(text, "command-name") : null;
	if (command) return [command, tag(text, "command-args")].filter(Boolean).join(" ");
	return (
		text
			.split("\n")
			.find((l) => l.trim())
			?.trim() ?? ""
	);
}
