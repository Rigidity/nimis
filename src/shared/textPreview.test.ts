import { expect, it } from "vitest";
import { canPreviewText, decodePreview, PREVIEW_BYTES } from "./textPreview";

it("offers only text and Markdown extensions", () => {
  expect(["a.TXT", "b.Md", "c.markdown"].every(canPreviewText)).toBe(true);
  expect(["a.md.pdf", "b.csv", "page.html", "a.png", "txt"].some(canPreviewText)).toBe(false);
});

it("distinguishes empty, exact and truncated previews without splitting characters", () => {
  expect(decodePreview(new Uint8Array())).toEqual({ text: "", truncated: false });
  const text = "a".repeat(PREVIEW_BYTES - 1);
  expect(decodePreview(Buffer.from(text + "!"))).toEqual({ text: text + "!", truncated: false });
  expect(decodePreview(Buffer.from(text + "🍏"))).toEqual({ text, truncated: true });
});

it("rejects binary and malformed UTF-8", () => {
  for (const byte of [0, 255, 195]) expect(() => decodePreview(Uint8Array.of(byte))).toThrow();
});
