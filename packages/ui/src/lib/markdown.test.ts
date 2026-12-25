import { describe, expect, test } from "bun:test";
import { parseInline, parseMarkdown } from "./markdown";

describe("parseMarkdown", () => {
	test("blocks agents write: heading, list, table, code, paragraph", () => {
		const blocks = parseMarkdown(
			[
				"## Result",
				"",
				"The server runs **Qwen 3.8**.",
				"",
				"- one",
				"- two `x`",
				"",
				"| Model | Size |",
				"|---|---|",
				"| a | 1 GB |",
				"",
				"```bash",
				"ls -la",
				"```",
			].join("\n"),
		);
		expect(blocks.map((b) => b.type)).toEqual(["heading", "paragraph", "list", "table", "code"]);
		const table = blocks[3];
		expect(table?.type === "table" && table.rows.length).toBe(1);
		const code = blocks[4];
		expect(code?.type === "code" && [code.lang, code.text]).toEqual(["bash", "ls -la"]);
	});

	test("an unclosed fence keeps the rest as code", () => {
		const [code] = parseMarkdown("```\nstill code");
		expect(code).toEqual({ type: "code", lang: "", text: "still code" });
	});
});

describe("parseInline", () => {
	test("code, bold, italics and http links; other link schemes stay text", () => {
		expect(
			parseInline("run `ls` **now** see [docs](https://x.io) or [bad](javascript:alert(1))"),
		).toEqual([
			{ type: "text", text: "run " },
			{ type: "code", text: "ls" },
			{ type: "text", text: " " },
			{ type: "strong", children: [{ type: "text", text: "now" }] },
			{ type: "text", text: " see " },
			{ type: "link", href: "https://x.io", children: [{ type: "text", text: "docs" }] },
			{ type: "text", text: " or [bad](javascript:alert(1))" },
		]);
	});
});

describe("line breaks other than \\n", () => {
	test.each(["\r", "\u2028", "\u2029"])("end a heading without hanging the parser (%j)", (br) => {
		expect(parseMarkdown(`# Heading${br}more`)).toEqual([
			{ type: "heading", level: 1, children: [{ type: "text", text: "Heading" }] },
			{ type: "paragraph", children: [{ type: "text", text: "more" }] },
		]);
	});

	test("any mix of control characters and line starts terminates", () => {
		const parts = ["#", "# ", " ", "\t", "\r", "\n", "\v", "\f", "\u0085", "\u00a0", "\u2028"];
		parts.push("\u2029", "\ufeff", "\0", ">", "- ", "1. ", "|", "|--|", "```", "~~~", "---", "a");
		let seed = 7;
		const next = () => {
			seed = (seed * 1103515245 + 12345) % 2147483648;
			return parts[Math.floor((seed / 2147483648) * parts.length)] ?? "";
		};
		for (let i = 0; i < 5000; i++) {
			const text = Array.from({ length: 12 }, next).join("");
			expect(parseMarkdown(text).length).toBeLessThanOrEqual(text.length);
		}
	});
});

describe("very long lines", () => {
	test.each([
		["open brackets", "[".repeat(100_000)],
		["blanks where a table rule could start", `a|b\n${" ".repeat(100_000)}x`],
		["blanks after a table rule", `a|b\n--${" ".repeat(100_000)}x`],
	])("%s parse without backtracking over the whole line", (_, text) => {
		const started = performance.now();
		parseMarkdown(text);
		expect(performance.now() - started).toBeLessThan(500);
	});
});
