import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { HtmlPreview, htmlContent, htmlImageUrl } from "./HtmlPreview";
import { watchHtmlImage, watchLocalImage } from "./localImages";

const gallery = { url: "file:///home/u/Light%20study/index.html", threadId: "test" };
afterEach(() => vi.unstubAllGlobals());

it("rebuilds a gallery inside a fixed scriptless frame without disclosing its source to the browser parser", () => {
  const text = `<!doctype html><meta charset="utf-8"><style>.set{display:grid}</style>
    <body class="gallery" style="background:navy" onload="alert(1)"><h1>Cave study</h1><nav><a href="#blue">First</a></nav>
    <section class="set" id="blue"><figure><a href="blue.png"><img src="./renders/blue.png" alt="Blue"></a>
    <figcaption>Blue lighting</figcaption></figure></section>`;
  const frame = renderToStaticMarkup(createElement(HtmlPreview, { ...gallery, text }));
  expect(frame).toContain('sandbox="allow-same-origin"');
  expect(frame).toContain("default-src &#x27;none&#x27;");
  expect(frame).toContain("img-src data:");
  expect(frame).not.toMatch(/Cave study|blue.png|file:/);
  const { attributes, content } = htmlContent(text, gallery);
  expect(attributes).toEqual({ class: "gallery", style: "background:navy" });
  const preview = renderToStaticMarkup(content);
  expect(preview).toContain("<style>.set{display:grid}</style>");
  expect(preview).toContain("<h1>Cave study</h1>");
  expect(preview).toContain('role="link"');
  expect(preview).toContain('class="set"');
  expect(preview).toContain('alt="Blue"');
  expect(preview).toContain("<figcaption>Blue lighting</figcaption>");
  expect(preview).not.toMatch(/src=|href=/);
});

it("drops active elements, navigation and alternate image sources, even when remote images in chat are enabled", () => {
  const text = `<meta http-equiv="refresh" content="0;url=https://example.org">
    <base href="file:///"><link rel=stylesheet href="style.css"><script>alert(1)</script>
    <iframe srcdoc="nested"></iframe><svg><image href="file:///x.png"></image></svg>
    <a href="https://example.org" ping="/log" onclick="alert(2)">Link</a>
    <picture><source srcset="other.png"><img src="https://example.org" srcset="other.png" onerror="alert(3)"></picture>`;
  const preview = renderToStaticMarkup(htmlContent(text, gallery).content);
  expect(preview).toContain("Image unavailable");
  expect(preview).not.toMatch(/alert|example|file:|src|href|other.png|ping|<iframe|<script|<svg|<meta|<base|<link/);
});

it("keeps relative images under the HTML folder and out of the unrestricted chat cache", async () => {
  const linked = htmlImageUrl(gallery.url, "./frames/a%20b%23%25.JPG")!;
  expect(linked).toBe("file:///home/u/Light%20study/frames/a%20b%23%25.JPG");
  for (const bad of ["https://host/a.png", "//host/a.png", "file:///a.png", "/a.png", "~/a.png", "../a.png",
    "%2E./a.png", "a%2fb.png", "a%5cb.png", "a/%2ehidden/b.png", "a.svg", "data:image/png,abc", "x?y.png", "x#y.png"]) {
    expect(htmlImageUrl(gallery.url, bad), bad).toBeUndefined();
  }
  const read = vi.fn(async () => "data:image/jpeg;base64,AAAA");
  vi.stubGlobal("window", { nimis: { previewLocalImage: read } });
  const notify = vi.fn();
  const chat = watchLocalImage("test", linked, notify);
  const html = watchHtmlImage("test", linked, notify);
  await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
  expect(read).toHaveBeenCalledWith({ linked }, "test");
  chat();
  html();
});
