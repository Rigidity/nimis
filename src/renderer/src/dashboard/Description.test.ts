import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ReviewMarkdown, reviewImage } from "./Description";

const repo = "octo/demo";
const path = repo + "/blob/" + "a".repeat(40) + "/phone.png";
const src = "https://github.com/" + path + "?raw=true";
const draw = (body: string, auto = true) => renderToStaticMarkup(createElement(ReviewMarkdown, { body, repo, auto }));

it("renders Markdown, HTTPS links and pinned public media without raw HTML, chat tools or trackers", () => {
  const html = draw(`## Results
**Passed** [test](https://example.com/report)

![phone](${src})

<img src="${src}" onerror="alert()" />

[local](file:///tmp/password) ![tracking](https://tracking.example/pixel)
[bad](javascript:alert(1)) [secret](https://me:pass@example.org)
<script>alert(1)</script>
<source srcset="https://tracking.example/pixel">`);
  expect(html).toContain("<strong>Passed</strong>");
  expect(html).toContain('href="https://example.com/report"');
  expect(html.match(/<img /g)).toHaveLength(2);
  expect(html).toMatch(/crossorigin="anonymous"/i);
  // GitHub redirects these without CORS headers, so an anonymous request for one always fails.
  const attachment = "https://github.com/user-attachments/assets/12345678-1234-1234-1234-123456789abc";
  const attached = draw(`![shot](${attachment})`);
  expect(attached).toContain(`src="${attachment}"`);
  expect(attached).toMatch(/referrerpolicy="no-referrer"/i);
  expect(attached).not.toMatch(/crossorigin/i);
  expect(html).toMatch(/referrerpolicy="no-referrer"/i);
  expect(html).not.toMatch(/<script|<source|onerror|href="(?:file|javascript)|me:pass|src="https:\/\/tracking/);
  const off = draw(`![phone](${src})`, false);
  expect(off).not.toContain("<img");
  expect(off).toContain('aria-label="Load GitHub image: phone"');
});

it("shows a description that would take too long to parse as it was written", () => {
  const long = "~a".repeat(6000);
  expect(draw(long)).toBe(`<p class="whitespace-pre-wrap select-text">${long}</p>`);
});

it("keeps a checklist's boxes beside their text", () => {
  expect(draw("- [x] Tests\n- [ ] Docs\n- Notes")).toMatch(/<li[^>]*flex[^>]*><span>☑<\/span><div[^>]*><p>Tests<\/p><\/div><\/li><li[^>]*flex[^>]*><span>☐<\/span>.*<li><p>Notes<\/p><\/li>/);
});

it("drops HTML markup and comments but keeps its words and safe images", () => {
  const html = draw(`<!-- Describe
your change -->
<p align="center">
  <img width="300" src="${src}"><br>
  <img src="${src}" alt="Second"><img src="https://tracking.example/pixel" alt="Pixel">
</p>

<table><tr><td>Fast</td></tr></table>

Press <kbd>Enter</kbd><br>twice`);
  expect(html.match(/<img /g)).toHaveLength(2);
  expect(html).toContain('alt="Second"');
  expect(html).toContain("Pixel · Image unavailable here");
  expect(html).toMatch(/Fast.*Press Enter<br\/>twice/s);
  expect(html).not.toMatch(/Describe|&lt;|tracking\.example|align|<table/);
});

it("rejects lookalikes, credentials, active formats, unpinned and unrelated images", () => {
  expect(reviewImage(src, repo)).toContain("https://raw.githubusercontent.com/octo/demo/");
  for (const url of [src.replace("github.com", "github.com.example"), src.replace("github.com", "token@github.com"),
    src.replace("octo", "elsewhere"), src.replace("png", "svg"), src.replace("raw=true", "token=abc"),
    src.replace("a".repeat(40), "main"), "data:image/png,hi", "file:///Users/me/test.png", "https://localhost/a.png"])
    expect(reviewImage(url, repo)).toBeUndefined();
});

it("never nests a media loader inside an external link", () => {
  for (const image of [`**![phone](${src})**`, `<img src="${src}" />`]) {
    const html = draw(`[${image}](https://example.org)`, false);
    expect(html).toContain("Load GitHub image");
    expect(html).not.toContain("<a ");
  }
});

it("shows GitHub's callouts as such, and other quotes as quotes", () => {
  const note = draw("> [!NOTE]\n> **Low Risk**\n>\n> - One area");
  expect(note).toMatch(/data-callout="note".*<strong>Low Risk<\/strong>.*One area/s);
  expect(note).not.toContain("[!NOTE]");
  expect(draw("> Just a quote")).toMatch(/<blockquote[^>]*><p>Just a quote/);
  expect(draw("> [!NOTHING]\n> Odd")).toContain("[!NOTHING]");
});
