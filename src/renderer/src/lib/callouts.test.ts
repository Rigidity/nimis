import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MessageResponse } from "@/components/ai-elements/message";
import { replyHeadline } from "@shared/headline";
import { speakableText } from "@shared/speakable";
import { RESPONSE_COMPONENTS } from "../Links";
import { parseChatBlocks } from "./markdownPlugins";

const render = (markdown: string) =>
  renderToStaticMarkup(createElement(MessageResponse, { parseMarkdownIntoBlocksFn: parseChatBlocks, components: RESPONSE_COMPONENTS }, markdown));

it.each([["NOTE", "Note", "info"], ["TIP", "Tip", "success"], ["IMPORTANT", "Important", "merged"], ["WARNING", "Warning", "warning"], ["CAUTION", "Caution", "destructive"]])(
  "draws [!%s] as a titled box in its own color", (marker, title, color) => {
    const html = render(`> [!${marker}]\n> Keep the **backup**.`);
    expect(html).toContain(`data-callout="${marker.toLowerCase()}"`);
    expect(html).toMatch(new RegExp(`text-${color}"><svg[^>]*aria-hidden.*</svg>${title}</p>`));
    expect(html).toMatch(/Keep the <[^>]+>backup</);
    expect(html).not.toMatch(/\[!|<blockquote/);
  });

it("takes the marker in any case, before a blank line, a hard break or nothing yet, and inside a list", () => {
  for (const markdown of ["> [!note]\n> body", "> [!NOTE]  \n> body", "> [!NOTE]\\\n> body", "> [!NOTE]\n>\n> body", "- item\n\n  > [!NOTE]\n  > body"]) {
    const html = render(markdown);
    expect(html, markdown).toContain('data-callout="note"');
    expect(html, markdown).toMatch(/<\/svg>Note<\/p>\s*<p[^>]*>\s*body<\/p>/);
  }
  expect(render("> [!NOTE]")).toMatch(/<\/svg>Note<\/p>\s*<\/div>/);
});

it("keeps lists and code inside a callout", () => {
  const html = render("> [!TIP]\n> Steps:\n> - one\n>\n> ```sh\n> npm test\n> ```");
  expect(html).toMatch(/data-callout="tip".*<li.*data-streamdown="code-block".*npm test/s);
});

it("leaves other quotes as they are", () => {
  for (const markdown of ["> Just a quote", "> [!NOTE] on one line", "> [!NOTE] **Title**\n> body", "> [!DANGER]\n> body", "> See `[!NOTE]`", "> text\n> [!NOTE]"]) {
    const html = render(markdown);
    expect(html, markdown).toContain("<blockquote");
    expect(html, markdown).not.toContain("data-callout");
  }
  expect(render("[!NOTE]\nbody")).not.toContain("data-callout");
});

it("says a callout's name instead of its marker, and leaves both out of headlines", () => {
  const reply = "> [!WARNING]\n> The backup failed.\n\nRun it again.";
  expect(speakableText(reply)).toBe("Warning.\n\nThe backup failed.\n\nRun it again.");
  expect(replyHeadline(reply)).toBe("The backup failed.");
  expect(speakableText("> [!NOTE] on one line")).toContain("on one line");
});
