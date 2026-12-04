import { describe, expect, it } from "vitest";
import { parseInline, parseMarkdown } from "../plugin/client/markdown";

/** Bead descriptions rendered as Markdown (owner, 2026-09-16). */
describe("Markdown for bead descriptions", () => {
  it("reads the shape real bead descriptions use", () => {
    const blocks = parseMarkdown(
      [
        "## Objective",
        "Add `greet_all(names)` to **src/greet.py**.",
        "",
        "## Acceptance Criteria",
        "- first",
        "  - nested",
        "- [x] done box",
        "1. step one",
        "> quoted request",
        "```bash",
        "br ready",
        "```",
        "| A | B |",
        "|---|---|",
        "| 1 | 2 |",
        "---",
      ].join("\n"),
    );
    expect(blocks.map((block) => block.kind)).toEqual([
      "heading", "paragraph", "heading", "bullet", "bullet", "bullet", "numbered", "quote", "code", "table", "rule",
    ]);
    expect(blocks[4]).toMatchObject({ kind: "bullet", depth: 1 });
    expect(blocks[5]).toMatchObject({ kind: "bullet", checked: true });
    expect(blocks[8]).toEqual({ kind: "code", language: "bash", text: "br ready" });
    expect(blocks[9]).toEqual({ kind: "table", header: ["A", "B"], rows: [["1", "2"]] });
  });

  it("joins wrapped paragraph lines and keeps unknown syntax as text", () => {
    expect(parseMarkdown("one\ntwo\n\n<b>raw</b>")).toEqual([
      { kind: "paragraph", spans: [{ text: "one two" }] },
      { kind: "paragraph", spans: [{ text: "<b>raw</b>" }] },
    ]);
  });

  it("splits inline code, bold and italic", () => {
    expect(parseInline("run `br ready`, **then** *close*")).toEqual([
      { text: "run " },
      { text: "br ready", code: true },
      { text: ", " },
      { text: "then", bold: true },
      { text: " " },
      { text: "close", italic: true },
    ]);
  });

  it("keeps an unterminated code fence instead of dropping the rest", () => {
    expect(parseMarkdown("```\nstill here")).toEqual([{ kind: "code", language: null, text: "still here" }]);
  });
});
