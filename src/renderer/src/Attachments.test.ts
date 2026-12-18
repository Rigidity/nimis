import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { MAX_REMOTE_DOWNLOAD_BYTES } from "@shared/types";
import { AttachedFile, attachmentPreview, composerFilePreview } from "./Attachments";
import { codeFence } from "./FilePreview";

afterEach(() => vi.unstubAllGlobals());

const file = (name: string, size = 3) => ({ kind: "file" as const, name, size, path: `/data/t/${name}` });

it("previews a sent PDF from the thread's own attachment, with a way to open it in its app on the Mac", async () => {
  const nimis = { readAttachment: vi.fn(async () => btoa("%PDF")), openAttachment: vi.fn(async () => {}), previewAttachment: vi.fn() };
  vi.stubGlobal("window", { nimis });
  const preview = attachmentPreview(file("report.pdf"), "t", true)!;
  expect(preview.kind).toBe("pdf");
  const blob = (await preview.read()) as Blob;
  expect(nimis.readAttachment).toHaveBeenCalledWith("t", "/data/t/report.pdf");
  expect(blob.type).toBe("application/pdf");
  expect(await blob.text()).toBe("%PDF");
  preview.openInApp!();
  expect(nimis.openAttachment).toHaveBeenCalledWith("t", "/data/t/report.pdf");
  // While a queued message is edited, it previews but doesn't open elsewhere.
  expect(attachmentPreview(file("report.pdf"), "t", false)!.openInApp).toBeUndefined();
});

it("reads text kinds through the capped text preview, and refuses to load a player file too big to send", async () => {
  const nimis = { readAttachment: vi.fn(), previewAttachment: vi.fn(async () => ({ text: "a,b", truncated: false })) };
  vi.stubGlobal("window", { nimis });
  await expect(attachmentPreview(file("data.csv"), "t", true)!.read()).resolves.toEqual({ text: "a,b", truncated: false });
  expect(nimis.previewAttachment).toHaveBeenCalledWith("t", "/data/t/data.csv");
  await expect(attachmentPreview(file("big.mov", MAX_REMOTE_DOWNLOAD_BYTES + 1), "t", true)!.read()).rejects.toThrow(/too big to preview here/);
  expect(nimis.readAttachment).not.toHaveBeenCalled();
});

it("keeps unknown types and staged uploads as they were", () => {
  expect(attachmentPreview(file("archive.zip"), "t", true)).toBeUndefined();
  expect(attachmentPreview({ kind: "staged", name: "clip.mp4", upload: "u", size: 1 }, "t", false)).toBeUndefined();
  expect(composerFilePreview("notes", new Blob(["x"]))).toBeUndefined();
});

it("previews uploads and composer files from their own bytes, typed by name", async () => {
  const upload = attachmentPreview({ kind: "upload", name: "a.md", mediaType: "", data: btoa("# hi") }, "t", false)!;
  await expect(upload.read()).resolves.toEqual({ text: "# hi", truncated: false });
  const audio = (await attachmentPreview({ kind: "upload", name: "a.mp3", mediaType: "text/html", data: btoa("ID3") }, "t", false)!.read()) as Blob;
  expect(audio.type).toBe("audio/mpeg");
  // Whatever the browser guessed for the file, a player gets only its media type.
  const video = (await composerFilePreview("clip.mp4", new Blob(["v"], { type: "text/html" }))!.read()) as Blob;
  expect(video.type).toBe("video/mp4");
  await expect(composerFilePreview("main.rs", new Blob(["fn main() {}"]))!.read()).resolves.toEqual({ text: "fn main() {}", truncated: false });
});

it("makes a previewable chip a button and leaves others as they were", () => {
  const html = renderToStaticMarkup(createElement(AttachedFile, { name: "a.pdf", preview: { kind: "pdf", read: async () => new Blob() } }));
  expect(html).toContain('aria-label="Preview a.pdf"');
  expect(renderToStaticMarkup(createElement(AttachedFile, { name: "a.zip" }))).not.toContain("<button");
});

it("fences code with more backticks than it holds", () => {
  expect(codeFence("a", "ts")).toBe("```ts\na\n```");
  expect(codeFence("x ```` y\n", "md")).toBe("`````md\nx ```` y\n`````");
});
