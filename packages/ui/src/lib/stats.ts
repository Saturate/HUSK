import type { DailyBreakdownRow } from "@husk/contracts";

export interface Totals {
	cost: number;
	sessions: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	/** Cache reads as a share of all prompt tokens (input + cache read + cache write). */
	cacheHitRate: number;
}

export function totals(rows: DailyBreakdownRow[]): Totals {
	const t = rows.reduce(
		(acc, r) => ({
			cost: acc.cost + r.cost_usd,
			sessions: acc.sessions + r.sessions,
			input: acc.input + r.input_tokens,
			output: acc.output + r.output_tokens,
			cacheRead: acc.cacheRead + r.cache_read_tokens,
			cacheWrite: acc.cacheWrite + r.cache_create_tokens,
		}),
		{ cost: 0, sessions: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	);
	const prompt = t.input + t.cacheRead + t.cacheWrite;
	return { ...t, cacheHitRate: prompt > 0 ? t.cacheRead / prompt : 0 };
}

/** Rows on or after `start` (YYYY-MM-DD) are the current period, the rest the one before. */
export function splitPeriods(
	rows: DailyBreakdownRow[],
	start: string,
): { current: DailyBreakdownRow[]; previous: DailyBreakdownRow[] } {
	return {
		current: rows.filter((r) => r.date >= start),
		previous: rows.filter((r) => r.date < start),
	};
}

export function change(current: number, previous: number): number | null {
	return previous > 0 ? (current - previous) / previous : null;
}

export function shares<T>(
	items: T[],
	value: (item: T) => number,
): { item: T; value: number; share: number }[] {
	const sum = items.reduce((a, i) => a + value(i), 0);
	return items
		.map((item) => ({ item, value: value(item), share: sum > 0 ? value(item) / sum : 0 }))
		.sort((a, b) => b.value - a.value);
}
