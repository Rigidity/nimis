import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { inlinePrompts, renderPrompts } from "../../scripts/prompts";

it("keeps PROMPTS.md current (run npm run prompts after changing instructions)", () => {
  const saved = readFileSync(new URL("../../PROMPTS.md", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  expect(saved).toBe(renderPrompts());
});

it("keeps both branches of inline messages and catches broken markers", () => {
  const body = 'const message = available ? "Continue" : "Wait";';
  const source = `// @prompt Example\n  ${body}\n// @endprompt`;
  expect(inlinePrompts("example.ts", source)).toEqual([expect.stringContaining(body)]);
  expect(() => inlinePrompts("example.ts", "// @prompt Missing end")).toThrow(/Unclosed/);
  expect(() => inlinePrompts("example.ts", "// @endprompt")).toThrow(/unmatched/);
  expect(() => inlinePrompts("example.ts", "// @prompt Missing end\n" + source)).toThrow(/Nested/);
});
