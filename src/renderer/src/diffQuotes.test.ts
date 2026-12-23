import { describe, it, expect } from "vitest";
import { diffQuotes, quoteBlock } from "./diffQuotes";

describe("quoting rendered diff rows", () => {
  it("splits a drag across replacements and gaps without quoting hidden lines", () => {
    expect(
      diffQuotes(
        [
          { line: 3, removed: false, text: "context" },
          { line: 4, removed: true, text: "old" },
          { line: 4, removed: false, text: "  new" },
          { line: 5, removed: false, text: "more" },
          { line: 16, removed: false, text: "last" },
        ],
        "new.ts",
        "old.ts",
        false,
      ).map(quoteBlock),
    ).toEqual([
      "new.ts:3-3\n```\ncontext\n```",
      "old.ts:4-4 (removed)\n```\nold\n```",
      "new.ts:4-5\n```\n  new\nmore\n```",
      "new.ts:16-16\n```\nlast\n```",
    ]);
  });
  it("quotes split context once whether the drag reaches one or both copies", () => {
    const row = { line: 4, removed: false, text: "context" };
    expect(diffQuotes([row, row], "file", null, false)).toEqual(diffQuotes([row], "file", null, false));
  });
  it("marks lines removed since they were viewed, which aren't the base's", () => {
    const rows = [{ line: 4, removed: true, text: "old" }, { line: 4, removed: false, text: "new" }];
    expect(diffQuotes(rows, "file", "file", true).map((q) => q.sinceViewed)).toEqual([true, undefined]);
    expect(diffQuotes(rows, "file", "file", false).map((q) => q.sinceViewed)).toEqual([undefined, undefined]);
  });
  it("preserves blank lines and fences", () => {
    expect(
      diffQuotes(
        [
          { line: 1, removed: false, text: "" },
          { line: 2, removed: false, text: "  ```" },
        ],
        "a.md",
        null,
        false,
      ).map(quoteBlock),
    ).toEqual(["a.md:1-2\n````\n\n  ```\n````"]);
  });
});
