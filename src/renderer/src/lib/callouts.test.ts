import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MessageResponse } from "@/components/ai-elements/message";
import { replyBrief } from "@shared/brief";
import { replyHeadline } from "@shared/headline";
import { speakableText } from "@shared/speakable";
import { renderPreviewMarkdown, RESPONSE_COMPONENTS } from "../Links";
import { parseChatBlocks } from "./markdownPlugins";

const render = (markdown: string) =>
  renderToStaticMarkup(createElement(MessageResponse, { parseMarkdownIntoBlocksFn: parseChatBlocks, components: RESPONSE_COMPONENTS }, markdown));

it.each([["NOTE", "Note", "info"], ["TIP", "Tip", "success"], ["IMPORTANT", "Important", "merged"], ["WARNING", "Warning", "warning"], ["CAUTION", "Caution", "destructive"]])(
  "draws [!%s] as a titled box in its own color", (marker, title, color) => {
    const html = render(`> [!${marker}]\n> Keep the **backup**.`);
    expect(html).toContain(`data-callout="${marker.toLowerCase()}"`);
    expect(html).toContain(`border-${color}/30 border-s-${color} bg-${color}/10`);
    expect(html).toMatch(new RegExp(`text-${color}"><svg[^>]*aria-hidden.*</svg>${title}</p>`));
    expect(html).toMatch(/Keep the <[^>]+>backup</);
    expect(html).not.toMatch(/\[!|<blockquote/);
  });

it("gives each its own icon, and draws them in previewed files too", () => {
  const icons = ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"].map((marker) => render(`> [!${marker}]\n> x`).match(/<svg.*?<\/svg>/s)![0]);
  expect(new Set(icons).size).toBe(5);
  expect(renderToStaticMarkup(renderPreviewMarkdown("> [!NOTE]\n> body"))).toContain('data-callout="note"');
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

it("says a callout's name instead of its marker, in the same sentence", () => {
  for (const callout of ["> [!WARNING]\n> The backup failed.", "> [!WARNING]\r\n> The backup failed.", "> [!WARNING]\n>\n> The backup failed."]) {
    const reply = `${callout}\n\nRun it again.`;
    expect(speakableText(reply)).toBe("Warning: The backup failed.\n\nRun it again.");
    expect(replyHeadline(reply)).toBe("Warning: The backup failed.");
  }
  expect(speakableText("> [!TIP]\n> - one\n> - two")).toBe("Tip:\n\none.\n\ntwo.");
  expect(speakableText("> [!NOTE] on one line")).toContain("[!NOTE] on one line");
});

it("keeps a callout's name with it in a spoken brief", () => {
  const brief = replyBrief(`The records are ready to go.\n\n> [!CAUTION]\n> Please confirm the deletion.\n\n${"All of the tests pass on this computer. ".repeat(6)}`);
  expect(brief.required).toContain("Caution: Please confirm the deletion.");
  expect(brief.rest).not.toContain("Caution");
});
