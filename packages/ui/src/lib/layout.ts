export type PageWidth = "bleed" | "wide" | "narrow";

const WIDE = ["/now", "/tracing", "/usage", "/dashboard"];

/** How much room a route gets: session views fill the window, data pages get a wide column. */
export function pageWidth(pathname: string): PageWidth {
	if (/^\/tracing\/[^/]+/.test(pathname)) return "bleed";
	if (WIDE.some((p) => pathname === p || pathname.startsWith(`${p}/`))) return "wide";
	return "narrow";
}
