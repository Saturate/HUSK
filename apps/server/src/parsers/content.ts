/** Reply text and tool output kept per span; the raw archive keeps full lines. */
export const MAX_OUTPUT = 8000;
const MAX_TITLE = 200;

/** A prompt's first line, as the session title until the agent names it. */
export function titleFromPrompt(text: string): string {
	const first = text.trim().split("\n")[0] ?? "";
	return first.slice(0, MAX_TITLE);
}

export function clampTitle(text: string): string {
	return text.trim().slice(0, MAX_TITLE);
}

function textOf(item: unknown): string | null {
	if (typeof item === "string") return item;
	if (
		typeof item === "object" &&
		item !== null &&
		"text" in item &&
		typeof item.text === "string"
	) {
		return item.text;
	}
	return null;
}

/**
 * Readable text of a tool result in any of the agents' shapes: a string, a
 * list of text items, or an object with `output`/`content`; anything else as
 * JSON. Truncated to MAX_OUTPUT.
 */
export function outputText(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	if (typeof value === "string") return value.slice(0, MAX_OUTPUT);
	if (Array.isArray(value)) {
		const texts = value.flatMap((v) => {
			const t = textOf(v);
			return t === null ? [] : [t];
		});
		if (texts.length > 0) return texts.join("\n").slice(0, MAX_OUTPUT);
	} else if (typeof value === "object") {
		for (const key of ["output", "content", "text"]) {
			const inner: unknown = key in value ? Reflect.get(value, key) : undefined;
			if (inner !== undefined && inner !== value) {
				const text = outputText(inner);
				if (text) return text;
			}
		}
	}
	return JSON.stringify(value).slice(0, MAX_OUTPUT);
}
