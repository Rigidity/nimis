import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Streamdown, type StreamdownProps } from "streamdown";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PaletteMode } from "@shared/theme";
import { MessageResponse } from "@/components/ai-elements/message";
import * as appearance from "../appearance";
import { renderPreviewMarkdown } from "../Links";
import { endsInDiagram, MERMAID_OPTIONS, MERMAID_PLUGIN } from "./mermaid";

vi.mock("../appearance", async (original) => ({ ...(await original<typeof appearance>()), useAppearance: vi.fn() }));
const appear = (mode: PaletteMode) => vi.mocked(appearance.useAppearance).mockReturnValue({ mode, derived: null, image: null });
beforeEach(() => void appear("light"));

vi.mock("streamdown", async (original) => {
  const streamdown = await original<typeof import("streamdown")>();
  return { ...streamdown, Streamdown: vi.fn((props: StreamdownProps) => createElement(streamdown.Streamdown, props)) };
});

const draw = async (source: string, mode: PaletteMode = "light") => (await MERMAID_PLUGIN.getMermaid(MERMAID_OPTIONS[mode].config).render("d", source)).svg;

describe("Mermaid diagrams", () => {
  it.each([
    ["flowchart", "flowchart LR\n  A[Start] --> B[Done]", "Start"],
    ["sequence", "sequenceDiagram\n  Guest->>Host: Knock", "Knock"],
  ])("draws a %s diagram", async (_, source, label) => {
    const svg = await draw(source);
    expect(svg).toMatch(/^<svg /);
    expect(svg).toContain(label);
  });

  it("uses Mermaid's theme for the app's appearance, whatever theme the diagram asks for", async () => {
    const source = "flowchart LR\n  A --> B";
    // The lines, dark on light and light on dark.
    expect(await draw(source)).toContain("--mermaid-lineColor,#1f2240");
    const onDark = await draw(source, "dark");
    expect(onDark).toContain("--mermaid-lineColor,#e8e9f7");
    expect(await draw(`%%{init: {"theme": "forest", "themeVariables": {"lineColor": "#000000"}}}%%\n${source}`, "dark")).toBe(onDark);
  });

  it.each(["light", "dark"] as const)("gives replies the %s theme and the source to fall back on", (mode) => {
    appear(mode);
    renderToStaticMarkup(createElement(MessageResponse, {}, "Hi"));
    expect(vi.mocked(Streamdown).mock.lastCall![0].mermaid).toBe(MERMAID_OPTIONS[mode]);
    const html = renderToStaticMarkup(createElement(MERMAID_OPTIONS[mode].errorComponent!, { chart: "A --> {{{", error: "", retry() {} }));
    expect(html).toContain("Couldn’t draw this diagram.");
    expect(html).toContain("A --&gt; {{{");
  });

  it("asks Mermaid for its strictest level", async () => {
    const { default: mermaid } = await import("mermaid");
    const render = vi.spyOn(mermaid, "render");
    await draw("flowchart LR\n  A --> B");
    expect(render.mock.lastCall![2]).toMatchObject({ config: { securityLevel: "stricter" } });
    render.mockRestore();
  });

  it("gives the drawing its own size, and none of the app's classes", async () => {
    const svg = await draw("flowchart LR\n  A:::hidden --> B");
    expect(svg).toMatch(/^<svg [^>]* width="\d+" height="\d+"/);
    expect(svg).not.toContain("class=");
    // At its own size, a browser couldn't make a PNG of this one.
    const wide = await draw(`flowchart LR\n  ${Array.from({ length: 90 }, (_, i) => `n${i}`).join(" --> ")}`);
    expect(Number(/ width="([\d.]+)"/.exec(wide)![1])).toBeCloseTo(13_000);
  });

  it("keeps the classes Mermaid hides moving dots by, for people who ask for less motion", async () => {
    const svg = await draw("flowchart LR\n  A e1@--> B\n  e1@{ step: 1 }");
    expect(svg).toContain("prefers-reduced-motion");
    expect(svg).toContain('class="edge-step-dot"');
  });

  it("offers no fullscreen view in a file preview, whose dialog would block it", () => {
    renderToStaticMarkup(renderPreviewMarkdown("Hi"));
    expect(vi.mocked(Streamdown).mock.lastCall![0].controls).toEqual({ mermaid: { fullscreen: false } });
  });

  it.each([
    ["an image on the web", 'flowchart LR\n  A@{ img: "https://example.org/a.png", w: 60, h: 60 } --> B'],
    ["an image from Nimis's own address", 'flowchart LR\n  A@{ img: "/a.png", w: 60, h: 60 } --> B'],
    ["an HTML image", 'flowchart LR\n  A["<img src=https://example.org/a.png>"] --> B'],
    ["a web link", 'flowchart LR\n  A --> B\n  click A "https://example.org"'],
    ["an image written into the diagram", 'flowchart LR\n  A@{ img: "data:image/png;base64,iVBORw0KGgo=", w: 60, h: 60 } --> B'],
    ["a relative link", 'flowchart LR\n  A --> B\n  click A "/a"'],
    ["a script", 'flowchart LR\n  A --> B\n  click A "javascript:alert(1)"'],
    ["a looser security level", '%%{init: {"securityLevel": "loose", "imageLabels": true, "secure": []}}%%\nflowchart LR\n  A["<img src=https://example.org/a.png>"] --> B\n  click A "https://example.org"'],
  ])("never shows or links to %s", async (_, source) => {
    const svg = await draw(source);
    expect(svg).toMatch(/^<svg /);
    expect(svg).not.toMatch(/<[^>]*\s(?:xlink:)?(?:href|src)=|<img|<script|url\((?!#)|\son\w+=/);
  });

  it("fails on a malformed diagram, for its source to be shown", async () => {
    await expect(draw("flowchart LR\n  A --> {{{")).rejects.toThrow();
  });

  it("knows when a reply being written ends inside a diagram", () => {
    expect(endsInDiagram("See:\n```mermaid\nflowchart LR")).toBe(true);
    expect(endsInDiagram("```mermaid\nA\n```\n1. Then\n   ```mermaid\n   B")).toBe(true);
    expect(endsInDiagram("```mermaid\nA\n```\nThen")).toBe(false);
    expect(endsInDiagram("```sh\nnpm test")).toBe(false);
  });

  it("draws only mermaid blocks, leaving other code in replies as it was", () => {
    const render = (language: string) => renderToStaticMarkup(createElement(MessageResponse, {}, `\`\`\`${language}\nflowchart LR\n\`\`\``));
    // The diagram's block loads on its own, so there's only its placeholder here.
    expect(render("mermaid")).not.toContain("code-block");
    expect(render("js")).toContain('data-streamdown="code-block"');
  });
});
