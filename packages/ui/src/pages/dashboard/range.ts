export const DASHBOARD_RANGES = { "7d": 7, "30d": 30, "90d": 90 } as const;
export type DashboardRange = keyof typeof DASHBOARD_RANGES;

export function isDashboardRange(v: string | null): v is DashboardRange {
	return Object.keys(DASHBOARD_RANGES).some((range) => range === v);
}

/** UTC calendar day `offsetDays` before today, as the server's daily rows use. */
export function isoDay(offsetDays: number): string {
	return new Date(Date.now() - offsetDays * 86_400_000).toISOString().slice(0, 10);
}
