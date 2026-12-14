import { describe, expect, it } from "vitest";
import { diffQuotes, quoteBlock } from "./diffQuotes";

describe("quoting a diff", () => {
  const body = "@@ -3,2 +3,3 @@ fn\n context\n-old\n+  new\n+more\n@@ -15 +16 @@\n last\n\\ No newline at end of file";
  it("splits hunks and removed lines, counting context on both sides", () => {
    expect(diffQuotes(body, 0, body.length, "new.ts", "old.ts").map(quoteBlock)).toEqual([
      "new.ts:3-3\n```\ncontext\n```",
      "old.ts:4-4 (removed)\n```\nold\n```",
      "new.ts:4-5\n```\n  new\nmore\n```",
      "new.ts:16-16\n```\nlast\n```",
    ]);
  });

  it("expands partial lines and excludes the line at the exclusive end", () => {
    expect(diffQuotes(body, body.indexOf("new"), body.indexOf("+more"), "x")).toEqual([
      { path: "x", start: 4, removed: false, lines: ["  new"] },
    ]);
    expect(diffQuotes(body, 0, body.indexOf(" context"), "x")).toEqual([]);
  });

  it("uses the old starting line for a deletion-only hunk", () => {
    const file = "@@ -42,2 +39,0 @@\n-first\n-second";
    expect(diffQuotes(file, 0, file.length, "x")).toEqual([
      { path: "x", start: 42, removed: true, lines: ["first", "second"] },
    ]);
  });

  it("preserves blank lines and fences in a new file", () => {
    const file = "@@ -0,0 +1,2 @@\n+\n+  ```";
    expect(diffQuotes(file, 0, file.length, "a.md").map(quoteBlock)).toEqual(["a.md:1-2\n````\n\n  ```\n````"]);
  });
});
