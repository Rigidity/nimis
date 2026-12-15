import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MessageResponse } from "@/components/ai-elements/message";
import { CHAT_REMARK_PLUGINS } from "./markdownPlugins";

function render(markdown: string) {
  return renderToStaticMarkup(createElement(MessageResponse, { remarkPlugins: CHAT_REMARK_PLUGINS }, markdown));
}

it("continues numbering across bold sections in a reply", () => {
  const markdown = `**Reading diffs**
1. **A real diff layout:** ...
2. **More context on demand:** ...
3. **Large diffs that still work:** ...

**Getting around**
4. **Navigation:** ...
5. **Per-commit view:** ...

**Reviewing**
6. **"Viewed" checkmarks per file,** ...
7. **Inline comments sent as one batch:** ...
8. **PR diffs:** ...`;
  const html = render(markdown);
  expect(html.match(/<ol\b/g)).toHaveLength(3);
  expect(html).toContain('start="4"');
  expect(html).toContain('start="6"');
  expect(html.match(/<li\b/g)).toHaveLength(8);
  expect(renderToStaticMarkup(createElement(MessageResponse, {}, markdown)).match(/<ol\b/g)).toHaveLength(1);
});

it("keeps normal lists starting at 1 and their nested items", () => {
  const html = render("Steps\n1. First\n   1. Inner\n2. Second");
  expect(html.match(/<li\b/g)).toHaveLength(3);
  expect(html).toMatch(/First\s*<ol\b/);
});

it.each([
  "**History**\n2026. was a year…",
  "Page\n4. **Navigation** is the title.",
  "**Page**\n4. was missing.",
  "See **chapter** 4. **Navigation**",
  "```md\n**Steps**\n4. **Four**\n5. **Five**\n```",
])("keeps numbers in prose or code out of lists in %s", (markdown) => {
  expect(render(markdown)).not.toContain("<ol");
});

it("recognizes consecutive plain items and a single bold item", () => {
  expect(render("**More**\n4. Four\n5. Five")).toContain('start="4"');
  expect(render("**More**\n6. **Six**")).toContain('start="6"');
});
