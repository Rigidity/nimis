import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { MAX_REMOTE_DOWNLOAD_BYTES } from "@shared/types";
import { AttachedFile, attachmentPreview, composerFilePreview } from "./Attachments";
import { codeLanguage } from "./codeLanguage";
import { previewStatus, TextBody } from "./FilePreview";

const bridge = vi.hoisted(() => ({ http: false }));
vi.mock("./httpBridge", () => ({ viaHttp: () => bridge.http }));

afterEach(() => {
  vi.unstubAllGlobals();
  bridge.http = false;
});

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

it("reads text kinds through the capped text preview, and leaves a player file too big to send opening as before", async () => {
  const nimis = { readAttachment: vi.fn(), previewAttachment: vi.fn(async () => ({ text: "a,b", truncated: false })) };
  vi.stubGlobal("window", { nimis });
  await expect(attachmentPreview(file("data.csv"), "t", true)!.read()).resolves.toEqual({ text: "a,b", truncated: false });
  expect(nimis.previewAttachment).toHaveBeenCalledWith("t", "/data/t/data.csv");
  expect(attachmentPreview(file("big.mov", MAX_REMOTE_DOWNLOAD_BYTES + 1), "t", true)).toBeUndefined();
  expect(attachmentPreview(file("big.mov", MAX_REMOTE_DOWNLOAD_BYTES), "t", true)?.kind).toBe("video");
});

it("offers no Open in default app on a paired device", async () => {
  bridge.http = true;
  vi.stubGlobal("window", { nimis: { readAttachment: vi.fn(async () => btoa("x")) } });
  const preview = attachmentPreview(file("song.mp3"), "t", true)!;
  expect(preview.openInApp).toBeUndefined();
  expect(((await preview.read()) as Blob).type).toBe("audio/mpeg");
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

it("renders tables, code and plain text, and says what was left out", () => {
  const table = renderToStaticMarkup(createElement(TextBody, { kind: "tsv", name: "a.tsv", text: "h1\th2\n<b>\t2\n" }));
  expect(table).toContain("<th");
  expect(table).toContain("&lt;b&gt;");
  expect(table).not.toContain("first 500 rows");
  const rows = Array.from({ length: 600 }, (_, i) => `${i}`).join("\n");
  expect(renderToStaticMarkup(createElement(TextBody, { kind: "csv", name: "a.csv", text: rows }))).toContain("Showing the first 500 rows.");
  // Code shows as text at once, highlighted once Shiki loads.
  expect(renderToStaticMarkup(createElement(TextBody, { kind: "code", name: "a.ts", text: "const a = 1;" }))).toContain("const a = 1;");
  expect(renderToStaticMarkup(createElement(TextBody, { kind: "markdown", name: "a.md", text: "# a" }))).toContain("<pre");
  expect(previewStatus("csv", { text: "a", truncated: true })).toBe("Showing the first 64 KiB of text.");
  expect(previewStatus("pdf", new Blob())).toBe("PDF");
  expect(previewStatus("text", { text: "", truncated: false })).toBe("This file is empty.");
  expect(previewStatus("pdf", new Error("That file isn't attached to this thread, or is gone."))).toMatch(/isn't attached/);
});

it("highlights by Shiki's name for a language, and as plain text when Shiki doesn't know it", () => {
  expect(["a.ts", "b.rs", "c.PY", "d.h", "e.clvm", "f.mk"].map(codeLanguage)).toEqual(["typescript", "rust", "python", "cpp", "text", "text"]);
});
