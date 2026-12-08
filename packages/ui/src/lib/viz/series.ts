import { utcDay } from "d3-time";

export interface DailyPoint {
	date: string;
	values: Record<string, number>;
	total: number;
}

function parseDay(day: string): Date {
	return new Date(`${day}T00:00:00Z`);
}

/** Every calendar day from `from` to `to`, inclusive, as YYYY-MM-DD (UTC). */
export function daysBetween(from: string, to: string): string[] {
	const end = parseDay(to);
	return utcDay
		.range(parseDay(from), new Date(end.getTime() + 1))
		.map((d) => d.toISOString().slice(0, 10));
}

/**
 * One point per day in `days` with a value per key; days and keys without
 * rows are zero, so a chart shows quiet days instead of skipping them.
 */
export function pivotDaily(
	rows: { date: string; key: string; value: number }[],
	days: string[],
	keys: string[],
): DailyPoint[] {
	const byDay = new Map<string, Record<string, number>>();
	for (const day of days) byDay.set(day, Object.fromEntries(keys.map((k) => [k, 0])));
	for (const row of rows) {
		const values = byDay.get(row.date);
		if (values && row.key in values) values[row.key] = (values[row.key] ?? 0) + row.value;
	}
	return days.map((date) => {
		const values = byDay.get(date) ?? {};
		return { date, values, total: Object.values(values).reduce((a, b) => a + b, 0) };
	});
}

/**
 * Series order for colour assignment: keys with a fixed slot (agents) first,
 * in that order, then the rest by total, largest first. Colour follows the
 * entity, so a key keeps its colour when others come and go.
 */
export function orderKeys(totals: Record<string, number>, fixed: readonly string[] = []): string[] {
	const present = Object.keys(totals);
	const pinned = fixed.filter((k) => present.includes(k));
	const rest = present
		.filter((k) => !fixed.includes(k))
		.sort((a, b) => (totals[b] ?? 0) - (totals[a] ?? 0));
	return [...pinned, ...rest];
}
