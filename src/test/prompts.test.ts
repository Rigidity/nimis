import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { inlinePrompts, renderPrompts } from "../../scripts/prompts";

const catalog = readFileSync(new URL("../../PROMPTS.md", import.meta.url), "utf8").replaceAll("\r\n", "\n");

it("keeps PROMPTS.md current (run pnpm run prompts after changing instructions)", () => {
  expect(catalog).toBe(renderPrompts());
});

it("keeps both branches of inline messages and catches broken markers", () => {
  const body = 'const message = available ? "Continue" : "Wait";';
  const source = `// @prompt Example\n  ${body}\n// @endprompt`;
  expect(inlinePrompts("example.ts", source)).toEqual([expect.stringContaining(body)]);
  expect(() => inlinePrompts("example.ts", "// @prompt Missing end")).toThrow(/Unclosed/);
  expect(() => inlinePrompts("example.ts", "// @endprompt")).toThrow(/unmatched/);
  expect(() => inlinePrompts("example.ts", "// @prompt Missing end\n" + source)).toThrow(/Nested/);
});

it("shows conditional instructions in the review copy", () => {
  for (const text of [
    "You aren't watching any threads", "No recent messages", "passes again", "new commits on PR",
    "you're asked to review PR", "is assigned to you", "Queued until unsnoozed", "Denied ${name}",
    "Latest reply:", "finished, not yet looked at", "Changed: owner/repo", "failed:",
    "Recovered input.", "Memory unavailable.", "resume unfinished work", "follow through on assigned work",
    "[Middle omitted]", "[The reply goes on.]",
  ]) expect(catalog).toContain(text);
  expect(catalog).toMatch(/NOW: .*\\\n> NAME: .*\\\n> BRANCH:/);
});
