// What a linked local file's preview dialog is given: how it reads the file and shows it in its folder.
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MessageResponse } from "@/components/ai-elements/message";
import type { FilePreview } from "./FilePreview";
import { previewStatus } from "./FilePreview";
import { LinksContext, RESPONSE_COMPONENTS } from "./Links";

const errors = vi.hoisted(() => ({ show: vi.fn() }));
vi.mock("./errors", async (importOriginal) => ({ ...(await importOriginal<typeof import("./errors")>()), showError: errors.show }));
// Render an open dialog inline.
vi.mock("@/components/ui/dialog", () => {
  const inline = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  return { Dialog: inline, DialogTrigger: inline, DialogContent: inline, DialogTitle: inline, DialogDescription: inline };
});
const dialogs = vi.hoisted(() => ({ previews: [] as unknown[] }));
vi.mock("./FilePreview", async (importOriginal) => {
  const real = await importOriginal<typeof import("./FilePreview")>();
  return { ...real, FilePreviewDialog: (props: Parameters<typeof real.FilePreviewDialog>[0]) => (dialogs.previews.push(props.preview), createElement(real.FilePreviewDialog, props)) };
});

const URL_WITH_SPACES = "file:///home/u/a%20b.png";
const nimis = { previewLocalImage: vi.fn(async () => `data:image/png;base64,${btoa("\x89PNG")}`), previewLocalFile: vi.fn(async () => ({ text: "# a", truncated: false })) };

/** Renders one link in a thread and returns its preview and markup. */
function link(url: string, reveal?: (url: string) => Promise<void>) {
  vi.stubGlobal("window", { nimis, ...(reveal && { revealLocalLink: reveal }) });
  const html = renderToStaticMarkup(createElement(LinksContext.Provider, { value: { repo: null, links: [], jiraSites: [], threadId: "t" } }, createElement(MessageResponse, { components: RESPONSE_COMPONENTS }, `[it](${url})`)));
  return { preview: dialogs.previews.at(-1) as FilePreview, html };
}

beforeEach(() => {
  vi.clearAllMocks();
  dialogs.previews.length = 0;
});
afterEach(() => vi.unstubAllGlobals());

it("reads a linked image on Linux through the checked preview, as an image of its own type", async () => {
  const { preview } = link(URL_WITH_SPACES, vi.fn(async () => {}));
  expect(preview.kind).toBe("image");
  const blob = (await preview.read()) as Blob;
  expect(nimis.previewLocalImage).toHaveBeenCalledWith(URL_WITH_SPACES, "t");
  expect(blob.type).toBe("image/png");
  expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  expect(previewStatus("image", blob)).toBe("Image");
  nimis.previewLocalImage.mockRejectedValueOnce(new Error("It's larger than 8 MB."));
  await expect(preview.read()).rejects.toThrow("It's larger than 8 MB.");
});

it("shows a previewed image or text file in its folder on Linux, and says why when it can't", async () => {
  for (const url of [URL_WITH_SPACES, "file:///home/u/a%20b.md"]) {
    const reveal = vi.fn(async () => {});
    const { preview, html } = link(url, reveal);
    expect(html).toContain("Show in folder");
    preview.reveal!();
    expect(reveal).toHaveBeenCalledWith(url);
  }
  const gone = new Error("Can't find or access this item.");
  link(URL_WITH_SPACES, vi.fn(async () => Promise.reject(gone))).preview.reveal!();
  await vi.waitFor(() => expect(errors.show).toHaveBeenCalledWith(gone));
});

it("has no folder button anywhere else", async () => {
  const { preview, html } = link("file:///home/u/a.md");
  expect(preview.reveal).toBeUndefined();
  expect(html).not.toContain("Show in folder");
  await expect(preview.read()).resolves.toEqual({ text: "# a", truncated: false });
  // By its thread, whose computer has the file.
  expect(nimis.previewLocalFile).toHaveBeenCalledWith("file:///home/u/a.md", "t");
});

it.each(["html", "HTM"])("offers a static preview only for linked .%s files on this computer", async ext => {
  const url = "file:///home/u/gallery/index." + ext;
  const { preview } = link(url);
  expect(preview.kind).toBe("code");
  expect(preview.html).toEqual({ url, threadId: "t" });
  expect(nimis.previewLocalFile).not.toHaveBeenCalled();
  await preview.read();
  expect(nimis.previewLocalFile).toHaveBeenCalledWith(url, "t");
  expect(nimis.previewLocalImage).not.toHaveBeenCalled();
  const paired = renderToStaticMarkup(createElement(LinksContext.Provider, { value: { repo: null, links: [], jiraSites: [], paired: true } },
    createElement(MessageResponse, { components: RESPONSE_COMPONENTS }, `[gallery](${url})`)));
  expect(paired).toContain("on the paired computer");
  expect(paired).not.toMatch(/button|iframe|href=/);
  expect(link(url + ".ts").preview.html).toBeUndefined();
});

it("uses the same local HTML preview in dashboard outcomes as in chat", async () => {
  const { ReportText } = await import("./dashboard/Report");
  const url = "file:///home/u/gallery/index.html";
  const { preview } = link(url);
  dialogs.previews.length = 0;
  renderToStaticMarkup(createElement(ReportText, {
    text: `[gallery](${url})`, at: 1, threadId: "t", projectId: null,
    context: { jiraSite: "", loadRemoteImages: true, repoOf: () => null, onOpen: () => {} },
  }));
  expect(dialogs.previews).toMatchObject([{ html: preview.html, kind: "code" }]);
});
