import { describe, expect, it } from "vitest";
import { fileSize, uploadFromDataUrl } from "./attachmentFiles";

describe("uploadFromDataUrl", () => {
  it("reads a data: URL as an upload, preferring the file's own media type", () => {
    expect(uploadFromDataUrl("data:image/png;base64,iVBO", "shot.png", "image/png")).toEqual({ kind: "upload", name: "shot.png", mediaType: "image/png", data: "iVBO" });
    expect(uploadFromDataUrl("data:text/plain;charset=utf-8;base64,aGk=", "", undefined)).toEqual({ kind: "upload", name: "file", mediaType: "text/plain", data: "aGk=" });
    // A file of no known type.
    expect(uploadFromDataUrl("data:application/octet-stream;base64,", "blob.bin", "")).toMatchObject({ mediaType: "application/octet-stream", data: "" });
  });

  it("refuses what isn't a base64 data: URL, like a blob: URL that couldn't be read", () => {
    expect(() => uploadFromDataUrl("blob:http://x/1", "a.png", "image/png")).toThrow(/Couldn't read a.png/);
  });
});

describe("fileSize", () => {
  it("says a size in the largest unit that keeps it readable", () => {
    expect(fileSize(820)).toBe("820 B");
    expect(fileSize(14 * 1024)).toBe("14 KB");
    expect(fileSize(3.2 * 1024 * 1024)).toBe("3.2 MB");
  });
});
