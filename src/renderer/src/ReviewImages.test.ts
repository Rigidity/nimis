import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ReviewImages } from "./ReviewImages";

const before = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4c+cOAAWAAr+nwcFpAAAAAElFTkSuQmCC";
const after = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
const render = (a: string, b: string) =>
  renderToStaticMarkup(createElement(ReviewImages, { before: a, after: b, path: "new.gif", oldPath: "old.png" }));

it("labels the exact old and new sides and enlarges each from a separate button", () => {
  const html = render(before, after);
  expect(html).toContain('aria-label="Enlarge Before · old.png"');
  expect(html).toContain('aria-label="Enlarge After · new.gif"');
  expect(html.match(/<img [^>]+>/g)).toEqual([expect.stringContaining(before), expect.stringContaining(after)]);
  expect(render("", after)).not.toContain("Before");
  expect(render(before, "")).not.toContain("After");
  expect(render(before, before).match(/<img /g)).toHaveLength(1);
});

it("keeps the available side and never loads remote or active content", () => {
  for (const other of ["Too large to preview.", "https://example.org/a.png", "data:image/svg+xml;base64,AAAA"]) {
    const html = render(before, other);
    expect(html).toContain(other);
    expect(html.match(/<img [^>]+>/g)).toEqual([expect.stringContaining(before)]);
  }
});
