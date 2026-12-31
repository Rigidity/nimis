import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { MessageResponse } from "@/components/ai-elements/message";
import { RESPONSE_COMPONENTS, TextWithLinks } from "./Links";
import { deliveries } from "./dashboard/keep";
import { externalLinkProps, externalTarget, openExternalLink } from "./externalLink";

const pr = "https://github.com/acme/app/pull/12/files?diff=split#discussion";
afterEach(() => vi.unstubAllGlobals());

it("keeps the full PR destination in messages on iOS, including Home Screen launches", () => {
  for (const standalone of [true, false]) {
    vi.stubGlobal("navigator", { userAgent: "iPhone", standalone });
    const reply = createElement(MessageResponse, { components: RESPONSE_COMPONENTS }, `[Review](${pr})`);
    for (const message of [reply, createElement(TextWithLinks, { text: pr })]) {
      expect(renderToStaticMarkup(message)).toContain(`href="${pr}" target="_self" rel="noreferrer"`);
    }
  }
});

it("only changes HTTPS GitHub PR destinations on mobile", () => {
  vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "Macintosh", maxTouchPoints: 5 });
  expect(externalTarget(pr)).toBe("_self");
  for (const url of [
    pr.replace("pull", "issues"),
    pr.replace("https", "http"),
    pr.replace(".com", ".com.example"),
    pr.replace("github", "user@github"),
    "https://example.com/browse/APP-1",
    "javascript:void(0)",
    "https://github.com/a/b/pull/12/../../other",
  ]) {
    expect(externalTarget(url)).toBe("_blank");
  }
});

it("follows sidebar and toast actions synchronously on Android and preserves desktop opens", () => {
  const link = { click: vi.fn() };
  const open = vi.fn();
  vi.stubGlobal("document", { createElement: () => link, querySelector: () => null });
  vi.stubGlobal("window", { open });
  vi.stubGlobal("navigator", { userAgent: "Android" });
  openExternalLink(pr);
  expect(link).toMatchObject({ href: pr, target: "_self", rel: "noreferrer" });
  expect(link.click).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
  for (const userAgent of ["Macintosh", "Electron/40 Mobile"]) {
    vi.stubGlobal("navigator", { userAgent });
    openExternalLink(pr);
    expect(open).toHaveBeenCalledWith(pr, "_blank", "noreferrer");
    open.mockClear();
  }
});

it("protects a linked reply or files added after render, then resumes same-tab navigation", () => {
  vi.stubGlobal("navigator", { userAgent: "iPhone" });
  const files = vi.fn();
  vi.stubGlobal("document", { querySelector: files });
  const { onClickCapture } = externalLinkProps(pr);
  const currentTarget = { target: "_self" } as HTMLAnchorElement;
  deliveries.set("peer", { draft: { revision: "1", text: "Wait" }, busy: false });
  try {
    onClickCapture!({ currentTarget });
    expect(currentTarget.target).toBe("_blank");
  } finally {
    deliveries.delete("peer");
  }
  files.mockReturnValueOnce({});
  onClickCapture!({ currentTarget });
  expect(currentTarget.target).toBe("_blank");
  onClickCapture!({ currentTarget });
  expect(currentTarget.target).toBe("_self");
});
