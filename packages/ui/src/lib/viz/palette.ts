import { useEffect, useState } from "react";

/**
 * Chart colours. Categorical slots are assigned in this fixed order and never
 * cycled; validated with the dataviz palette checker (adjacent CVD ΔE ≥ 8.4,
 * normal-vision ΔE ≥ 19.3) against HUSK's surfaces: dark #1b1b1b / #2c2c2c,
 * light #fcfcfb. Slot 6 sits at 2.8:1 on dark cards, so charts with six or
 * more series carry direct labels or a table.
 */
const CATEGORICAL = {
	light: ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#6250d6", "#e34948"],
	dark: ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#008300", "#9085e9", "#e66767"],
} as const;

/** Reserved for state, never used as a series colour; always shown with an icon or label. */
export const STATUS = {
	good: "#0ca30c",
	warning: "#fab219",
	serious: "#ec835a",
	critical: "#d03b3b",
} as const;

/** Agents keep the same colour in every chart. */
export const AGENT_ORDER = ["claude-code", "codex", "opencode", "pi"] as const;

/** Past eight series the rest fold into "Other" rather than reusing hues. */
export const MAX_SERIES = 8;
export const OTHER_KEY = "__other__";

export type ColorMode = "light" | "dark";

function currentMode(): ColorMode {
	if (typeof window === "undefined" || !window.matchMedia) return "dark";
	return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/** Follows the OS setting, like the app theme does. */
export function useColorMode(): ColorMode {
	const [mode, setMode] = useState<ColorMode>(currentMode);
	useEffect(() => {
		const query = window.matchMedia("(prefers-color-scheme: dark)");
		const update = () => setMode(query.matches ? "dark" : "light");
		query.addEventListener("change", update);
		return () => query.removeEventListener("change", update);
	}, []);
	return mode;
}

/** Colour per key for a chart whose series are `orderedKeys` (see orderKeys). */
export function seriesColors(orderedKeys: string[], mode: ColorMode): Record<string, string> {
	const slots = CATEGORICAL[mode];
	const out: Record<string, string> = {};
	orderedKeys.forEach((key, i) => {
		out[key] = key === OTHER_KEY ? "#8a8a86" : (slots[i % slots.length] ?? slots[0]);
	});
	return out;
}

/** Keep the first MAX_SERIES - 1 keys and merge the rest into "Other". */
export function capSeries(orderedKeys: string[]): { keys: string[]; folded: Set<string> } {
	if (orderedKeys.length <= MAX_SERIES) return { keys: orderedKeys, folded: new Set() };
	const kept = orderedKeys.slice(0, MAX_SERIES - 1);
	return { keys: [...kept, OTHER_KEY], folded: new Set(orderedKeys.slice(MAX_SERIES - 1)) };
}

/**
 * A fixed categorical slot (1-based), for measures that are not agents:
 * token charts use slots past the four agents so blue never means both
 * "Claude Code" and "input" on one page.
 */
export function slotColor(slot: number, mode: ColorMode): string {
	const slots = CATEGORICAL[mode];
	return slots[(slot - 1) % slots.length] ?? slots[0];
}
