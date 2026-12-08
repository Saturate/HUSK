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
