import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { PATCH_TOOL } from "@shared/tools";
import { fieldLabel, ToolDetails } from "./ToolDetails";

const drawn = (name: string, input: unknown) => renderToStaticMarkup(createElement(ToolDetails, { name, input }))
  .replace(/<\/(p|pre|dt|dd)>/g, "\n").replace(/<[^>]*>/g, "").replaceAll("&quot;", '"').replaceAll("&gt;", ">").trim();

it("shows a command as it runs, under what it's for, with every other setting", () => {
  expect(drawn("Bash", { command: "cd app\npnpm test", description: "Run the tests", timeout: 60000, run_in_background: true }))
    .toBe("Run the tests\ncd app\npnpm test\nTimeout\n60000\nRun in background\nYes");
});

it("shows an edit as a diff, and whatever else it sets", () => {
  expect(drawn("Edit", { file_path: "/a.ts", old_string: "one\ntwo", new_string: "one\n2", replace_all: true })).toBe("/a.ts\n one\n-two\n+2\nReplace all\nYes");
  // A line break at the end is a change too.
  expect(drawn("Edit", { file_path: "/a.ts", old_string: "one\n", new_string: "one" })).toBe("/a.ts\n one\n-");
});

it("shows each file of a patch over its own diff", () => {
  const changes = [
    { path: "a.ts", kind: "update", movePath: "b.ts", diff: "@@ -1 +1 @@\n-a\n+b\n" },
    { path: "new.ts", kind: "add", diff: "hello\n" },
    { path: "old.ts", kind: "delete", diff: "" },
  ];
  expect(drawn(PATCH_TOOL, { changes, grantRoot: "/tmp" })).toBe("Update a.ts → b.ts\n@@ -1 +1 @@\n-a\n+b\nAdd new.ts\nhello\nDelete old.ts\nGrant root\n/tmp");
});

it("lists what it doesn't know by name, and never leaves out what a layout has no place for", () => {
  expect(drawn("mcp__crm__find", { url: "https://a.test", limit: 0, exact: false, note: "", none: null, filter: { by: "name" } }))
    .toBe('URL\nhttps://a.test\nLimit\n0\nExact\nNo\nNote\nEmpty\nNone\nnull\nFilter\n{\n  "by": "name"\n}');
  for (const [name, input] of [
    [PATCH_TOOL, { changes: [{ path: "a", kind: "add", diff: "x", mode: "odd" }] }],
    [PATCH_TOOL, { changes: [{ path: "a", kind: "odd" }] }],
    ["Bash", { command: ["odd"] }],
    ["Bash", { command: "ls", description: { odd: 1 } }],
    ["Edit", { file_path: "a", old_string: "b", new_string: ["odd"] }],
    ["Read", "odd"],
  ] as const) expect(drawn(name, input), JSON.stringify(input)).toContain("odd");
  expect(drawn("Read", {})).toBe("Nothing was passed to it.");
});

it("writes out characters that would hide or reorder what's shown", () => {
  expect(drawn("Bash", { command: "ls\r\u001b[8m\u202eevil\u200b\ttab" })).toBe("ls\\r\\u001b[8m\\u202eevil\\u200b\ttab");
  expect(drawn("Bash", { command: "ls\u061c\u2060\u{e0041} 👩‍💻" })).toBe("ls\\u061c\\u2060\\ue0041 👩‍💻");
  expect(drawn("Bash", { command: "ls", description: "Safe\u202e" })).toContain("Safe\\u202e");
  expect(drawn("Read", { "a\u202e": "b\u202e" })).toBe("a\\u202e\nb\\u202e");
});

it("names a field in words", () => {
  expect(["file_path", "dangerouslyDisableSandbox", "url", "threadId", "-A", "_meta", "", "a_"].map(fieldLabel)).toEqual(["File path", "Dangerously disable sandbox", "URL", "Thread ID", "-A", "_meta", '""', "A"]);
});
