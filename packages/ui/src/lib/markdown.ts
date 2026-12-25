/**
 * The subset of Markdown agents write in replies: headings, paragraphs,
 * lists, quotes, fenced code and pipe tables, with inline code, bold,
 * italics and links. Parsed to plain data; the view renders it without
 * ever setting HTML.
 */

export type Inline =
	| { type: "text"; text: string }
	| { type: "code"; text: string }
	| { type: "strong"; children: Inline[] }
	| { type: "em"; children: Inline[] }
	| { type: "link"; href: string; children: Inline[] };

export type Block =
	| { type: "heading"; level: number; children: Inline[] }
	| { type: "paragraph"; children: Inline[] }
	| { type: "code"; lang: string; text: string }
	| { type: "list"; ordered: boolean; items: Inline[][] }
	| { type: "quote"; children: Inline[] }
	| { type: "table"; head: Inline[][]; rows: Inline[][][] }
	| { type: "rule" };

const INLINE =
	/(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\[[^[\]\n]+\]\(https?:\/\/[^)\s]+\))|(\*[^*\s][^*\n]*\*)|(\b_[^_\n]+_\b)/;

export function parseInline(text: string): Inline[] {
	const out: Inline[] = [];
	let rest = text;
	while (rest.length > 0) {
		const m = INLINE.exec(rest);
		if (!m || m.index === undefined) {
			out.push({ type: "text", text: rest });
			break;
		}
		if (m.index > 0) out.push({ type: "text", text: rest.slice(0, m.index) });
		const token = m[0];
		if (m[1]) out.push({ type: "code", text: token.slice(1, -1) });
		else if (m[2]) out.push({ type: "strong", children: parseInline(token.slice(2, -2)) });
		else if (m[3]) {
			const close = token.indexOf("](");
			out.push({
				type: "link",
				href: token.slice(close + 2, -1),
				children: parseInline(token.slice(1, close)),
			});
		} else out.push({ type: "em", children: parseInline(token.slice(1, -1)) });
		rest = rest.slice(m.index + token.length);
	}
	return out;
}

function cells(line: string): string[] {
	return line
		.trim()
		.replace(/^\|/, "")
		.replace(/\|$/, "")
		.split("|")
		.map((c) => c.trim());
}

const TABLE_RULE = /^\s*(\|\s*)?:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*(\|\s*)?$/;
const LIST_ITEM = /^\s*([-*+]|\d+[.)])\s+(.*)$/;

export function parseMarkdown(source: string): Block[] {
	const lines = source.split(/\r\n|[\r\n\u2028\u2029]/);
	const blocks: Block[] = [];
	let i = 0;
	while (i < lines.length) {
		const line = lines[i] ?? "";
		const fence = /^\s*(```+|~~~+)\s*([\w+-]*)/.exec(line);
		if (fence) {
			const marker = fence[1] ?? "```";
			const body: string[] = [];
			i++;
			while (i < lines.length && !(lines[i] ?? "").trim().startsWith(marker)) {
				body.push(lines[i] ?? "");
				i++;
			}
			i++;
			blocks.push({ type: "code", lang: fence[2] ?? "", text: body.join("\n") });
			continue;
		}
		if (line.trim() === "") {
			i++;
			continue;
		}
		const heading = /^(#{1,6})\s+(.*)$/.exec(line);
		if (heading) {
			blocks.push({
				type: "heading",
				level: heading[1]?.length ?? 1,
				children: parseInline(heading[2] ?? ""),
			});
			i++;
			continue;
		}
		if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
			blocks.push({ type: "rule" });
			i++;
			continue;
		}
		if (line.includes("|") && TABLE_RULE.test(lines[i + 1] ?? "")) {
			const head = cells(line).map(parseInline);
			i += 2;
			const rows: Inline[][][] = [];
			while (i < lines.length && (lines[i] ?? "").includes("|") && (lines[i] ?? "").trim() !== "") {
				rows.push(cells(lines[i] ?? "").map(parseInline));
				i++;
			}
			blocks.push({ type: "table", head, rows });
			continue;
		}
		const item = LIST_ITEM.exec(line);
		if (item) {
			const ordered = /\d/.test(item[1] ?? "");
			const items: Inline[][] = [];
			while (i < lines.length) {
				const m = LIST_ITEM.exec(lines[i] ?? "");
				if (m) {
					items.push(parseInline(m[2] ?? ""));
					i++;
				} else if (/^\s{2,}\S/.test(lines[i] ?? "") && items.length > 0) {
					items[items.length - 1]?.push({ type: "text", text: ` ${(lines[i] ?? "").trim()}` });
					i++;
				} else break;
			}
			blocks.push({ type: "list", ordered, items });
			continue;
		}
		if (line.startsWith(">")) {
			const body: string[] = [];
			while (i < lines.length && (lines[i] ?? "").startsWith(">")) {
				body.push((lines[i] ?? "").replace(/^>\s?/, ""));
				i++;
			}
			blocks.push({ type: "quote", children: parseInline(body.join(" ")) });
			continue;
		}
		const para: string[] = [];
		while (i < lines.length) {
			const l = lines[i] ?? "";
			if (
				para.length > 0 &&
				(l.trim() === "" ||
					/^(#{1,6})\s/.test(l) ||
					/^\s*(```|~~~)/.test(l) ||
					LIST_ITEM.test(l) ||
					l.startsWith(">") ||
					(l.includes("|") && TABLE_RULE.test(lines[i + 1] ?? "")))
			) {
				break;
			}
			para.push(l);
			i++;
		}
		blocks.push({ type: "paragraph", children: parseInline(para.join("\n")) });
	}
	return blocks;
}
