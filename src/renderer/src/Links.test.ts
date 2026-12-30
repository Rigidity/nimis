import { readFileSync } from "node:fs";
import { type ComponentProps, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MessageResponse } from "@/components/ai-elements/message";
import { describe, expect, it, vi } from "vitest";
import { conflictNote, LinksContext, RESPONSE_COMPONENTS, SettledImage } from "./Links";

/** The text of each chip a reply's markdown renders as, with the spaces between its parts collapsed. */
function chips(markdown: string): string[] {
  const html = renderToStaticMarkup(
    createElement(LinksContext.Provider, { value: { repo: "acme/app", links: [], jiraSites: [] } }, createElement(MessageResponse, { components: RESPONSE_COMPONENTS }, markdown)),
  );
  return [...html.matchAll(/<a [^>]*>(.*?)<\/a>/g)].map((m) => m[1].replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim());
}

it.each([
  [undefined, /^Uses paid turns .* 3 attempts left\.$/],
  [{ paused: true, attempts: 1, blocked: false }, /^Paused until you turn it on here\. Uses paid turns .* 2 attempts left\.$/],
  [{ paused: true, stopped: true as const, attempts: 0, blocked: false }, /^Paused by a stop .* any message that isn't a stop\. Uses paid turns/],
  [{ paused: true, stopped: true as const, attempts: 1, blocked: true }, /^Paused by a stop .* allow a retry\. Uses paid turns/],
  [{ paused: true, stopped: true as const, attempts: 3, blocked: true }, /^Limit reached/],
])("says why a PR's conflicts are paused and what resumes them (%#)", (state, note) => expect(conflictNote(state, null)).toMatch(note));

it("says whose settings a linked computer's PR goes by", () => expect(conflictNote(undefined, "Studio")).toContain("in Settings → Pull requests on Studio, is set"));

describe("ResponseLink", () => {
  it("shows a link written as its own ref once, however it's written", () => {
    const url = "https://github.com/acme/app/pull/12";
    expect(chips(`[#12](${url}) [app#12](${url}) [ACME/App#12](${url}) [\`#12\`](${url}) [ \`#12\` ](${url}) ${url}`)).toEqual(["#12", "#12", "#12", "#12", "#12", "#12"]);
  });

  it("keeps text that says something else, in front of the ref", () => {
    expect(chips("[the fix](https://github.com/acme/app/pull/12) [#11](https://github.com/acme/app/issues/12) [`npm test`](https://github.com/acme/app/pull/12)")).toEqual([
      "the fix #12",
      "#11 #12",
      "npm test #12",
    ]);
  });
});

describe("local links in saved and streaming replies", () => {
  const render = (text: string) => renderToStaticMarkup(createElement(MessageResponse, { components: RESPONSE_COMPONENTS }, text));

  it("explains desktop-only actions without emitting a navigable URL", () => {
    const root = "file:///Users/demo/Pictures/Sage-0.14.0-Review";
    const html = render(`[Preview all ten](${root}/Overview.jpg) [Full-resolution screenshots](${root}/Full-10)`);
    expect(html.match(/desktop app only/g)).toHaveLength(2);
    expect(html).toContain("Preview all ten");
    expect(html).toContain("Full-resolution screenshots");
    expect(html).not.toMatch(/href=|file:|blocked|<button/);
  });

  it("shows the decoded destination on the Mac without opening anything on render", () => {
    const viewLocalLink = vi.fn();
    vi.stubGlobal("window", { viewLocalLink });
    try {
      const html = render("[image](file:///tmp/caf%C3%A9%20%231%3F%2520.jpg)");
      expect(html).toContain('<button type="button"');
      expect(html).toContain('title="/tmp/café #1?%20.jpg"');
      // Quick Look, not the in-app dialog.
      expect(html).toContain("↗ Mac");
      expect(html).not.toContain("aria-haspopup");
      expect(html).not.toContain("href=");
      expect(viewLocalLink).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("previews images in the app on Linux and shows folders and other files in the file manager", () => {
    const revealLocalLink = vi.fn();
    vi.stubGlobal("window", { revealLocalLink });
    try {
      const html = render("[image](file:///tmp/a.png) [folder](file:///tmp/out) [doc](file:///tmp/a.pdf) [notes](file:///tmp/a.md)");
      expect(html.match(/<button/g)).toHaveLength(4);
      // The image and the text open dialogs.
      expect(html.match(/aria-haspopup="dialog"/g)).toHaveLength(2);
      expect(html).toContain('title="/tmp/a.png"');
      expect(html).toContain('title="Show /tmp/out in its folder"');
      expect(html).toContain('title="Show /tmp/a.pdf in its folder"');
      expect(html).not.toMatch(/Mac|desktop app|href=|file:/);
      expect(revealLocalLink).not.toHaveBeenCalled();
      // A paired device's links stay text: the files are on the other machine.
      const paired = renderToStaticMarkup(createElement(LinksContext.Provider, { value: { repo: null, links: [], jiraSites: [], paired: true } },
        createElement(MessageResponse, { components: RESPONSE_COMPONENTS }, "[image](file:///tmp/a.png)")));
      expect(paired).not.toContain("<button");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("leaves unsafe URLs, embedded files and HTML to the sanitizer", () => {
    const html = render('[bad](file://host/a.jpg) [run](javascript:alert) ![image](file:///private.png) <a href="file:///secret">html</a>');
    expect(html).not.toMatch(/desktop app only|file:|javascript:|<img/);
    expect(html).toContain("[blocked]");
    expect(render("[site](https://example.org/path?a=b)")).toContain('href="https://example.org/path?a=b"');
    expect(render("`[code](file:///a.jpg)`")).toContain("file:///a.jpg");
  });
});

it("handles reference links without exposing local URLs to the browser", () => {
  const markdown = "[Preview][item] ![inline][item]\n\n[item]: file:///tmp/Overview.jpg";
  const html = renderToStaticMarkup(createElement(MessageResponse, { components: RESPONSE_COMPONENTS }, markdown));
  expect(html).toContain("desktop app only");
  expect(html).not.toMatch(/<img|file:|nimis-local/);
});

it("offers linked text files as an in-app preview on every device, without a navigable URL", () => {
  const html = renderToStaticMarkup(createElement(MessageResponse, { components: RESPONSE_COMPONENTS }, "[README.md](file:///Users/demo/Documents/README.md) [secret](file:///Users/demo/.env)"));
  expect(html).toContain('title="/Users/demo/Documents/README.md"');
  expect(html.match(/<button/g)).toHaveLength(1);
  // A file that isn't text keeps the Mac-only note.
  expect(html.match(/desktop app only/g)).toHaveLength(1);
  expect(html).not.toMatch(/href=|file:/);
});

describe("Markdown images", () => {
  const render = (text: string) => renderToStaticMarkup(createElement(MessageResponse, { components: RESPONSE_COMPONENTS }, text));

  const inThread = (markdown: string, loadRemoteImages = true) => renderToStaticMarkup(
    createElement(LinksContext.Provider, { value: { repo: null, links: [], jiraSites: [], threadId: "t", loadRemoteImages } },
      createElement(MessageResponse, { components: RESPONSE_COMPONENTS }, markdown)),
  );

  it.each(["~/Documents/a.png", "file:///Users/me/a.png", "/Users/me/a.png", "tile.png", "./a.png"])("routes %s to a checked read without a browser URL", (src) => {
    const html = inThread(`![Texture](${src})`);
    expect(html).toContain("Loading image");
    expect(html).not.toMatch(/<img|src=|file:|nimis-image/);
  });

  it("says why an image on another computer or at an address it doesn't load can't show", () => {
    const paired = renderToStaticMarkup(createElement(LinksContext.Provider, { value: { repo: null, links: [], jiraSites: [], paired: true } },
      createElement(MessageResponse, { components: RESPONSE_COMPONENTS }, "![Texture](/tmp/a.png)")));
    expect(paired).toContain("Image unavailable · Texture");
    expect(paired).toContain("Open the thread there to see it.");
    expect(paired).not.toMatch(/<img|\/tmp/);
    for (const src of ["http://example.org/a.png", "sandbox:/tmp/a.png", "data:image/png;base64,aa", "../a.png", "a.png?x", "/tmp/a#1.png", "file:///tmp/../a.png", "file://host/a.png"]) {
      const html = inThread(`![Texture](${src})`);
      expect(html, src).toContain("Image unavailable · Texture");
      expect(html, src).toContain("Only https addresses and plain file paths show");
      expect(html, src).not.toMatch(/<img|src=/);
    }
    // A file that isn't an image Nimis shows is still asked for, so the answer says so.
    expect(inThread("![Texture](/tmp/a.svg)")).toContain("Loading image");
  });

  it("shows only an image's text while its address is still being written", () => {
    for (const part of ["![Texture](/tmp/a.p", "![Texture](https://example.org/a.p"]) {
      const html = inThread(part);
      expect(html, part).toContain("Texture");
      expect(html, part).not.toMatch(/unavailable|Loading|<img|src=/);
    }
  });

  it("shows an image once it's read, or the reason it can't show", () => {
    const settled = (image: ComponentProps<typeof SettledImage>["image"]) => renderToStaticMarkup(createElement(SettledImage, { image, alt: "Texture" }));
    expect(settled({ url: "data:image/png;base64,aa" })).toContain('src="data:image/png;base64,aa"');
    const html = settled({ problem: "It's larger than 8 MB." });
    expect(html).toContain("Image unavailable · Texture");
    expect(html).toContain("It&#x27;s larger than 8 MB.");
  });

  it("holds back remote sources when automatic loading is off, including linked and HTML images", () => {
    const html = inThread('![One](https://host.example/a) [![Two](https://host.example/b)](https://example.org) <img src="https://host.example/c">', false);
    expect(html).toContain("Load image from host.example");
    expect(html).toContain("Two");
    expect(html).not.toMatch(/<img|src=|preload|host.example\//);
    expect(inThread("![Texture](tile.png)", false)).toContain("Loading image");
  });

  it("permits HTTPS images in the renderer CSP without enabling HTTP or file URLs", () => {
    const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
    expect(html.match(/img-src [^;]+/)?.[0]).toBe("img-src 'self' data: blob: https:");
  });

  it("loads HTTPS images inline without sending the page URL", () => {
    const html = render("![Poster](https://example.org/poster.jpg)");
    expect(html).toMatch(/<img [^>]*src="https:\/\/example.org\/poster.jpg"/);
    expect(html).toContain('alt="Poster"');
    expect(html).toContain('referrerPolicy="no-referrer"');
    expect(html).toContain("max-w-full");
  });

  it.each(["http://example.org/x", "//example.org/x", "/x", "file:///x", "javascript:alert", "data:image/svg+xml,x", "blob:https://example.org/x"])("never loads %s", (url) => {
    expect(render(`![Poster](${url})`)).not.toContain("<img");
  });

  it("preserves the enclosing link without nesting a viewer button", () => {
    const html = render("[![Badge](https://example.org/badge.png)](https://example.org/)");
    expect(html).toContain("<img");
    expect(html).not.toContain("cursor-zoom-in");
  });

  it("ignores alternate sources and event handlers in HTML", () => {
    const html = render('<picture><source srcset="http://example.org/x"><img src="https://example.org/y" onerror="alert(1)"></picture>');
    expect(html).not.toMatch(/srcset|onerror|http:/i);
  });
});
