import { describe, expect, it, vi } from "vitest";
import { MAX_INLINE_UPLOAD_BYTES, UPLOAD_CHUNK_BYTES } from "@shared/types";
import { blobBase64, fileSize, fitImage, MAX_INLINE_MESSAGE_BYTES, type PendingFile, prepareUploads, type UploadApi, uploadFromDataUrl } from "./attachmentFiles";

/** An UploadApi that keeps what it's sent, failing the chunk call `failAt` if given. */
function fakeApi(failAt?: number) {
  const uploads = new Map<string, { size: number; data: Buffer[] }>();
  let calls = 0;
  const api: UploadApi = {
    startUpload: vi.fn(async (_name: string, size: number) => {
      const id = `u${uploads.size + 1}`;
      uploads.set(id, { size, data: [] });
      return id;
    }),
    uploadChunk: vi.fn(async (id: string, offset: number, data: string) => {
      if (++calls === failAt) throw new Error("connection lost");
      const upload = uploads.get(id)!;
      expect(offset).toBe(upload.data.reduce((n, b) => n + b.length, 0));
      upload.data.push(Buffer.from(data, "base64"));
    }),
    cancelUpload: vi.fn(async (id: string) => void uploads.delete(id)),
  };
  return { api, uploads };
}

const file = (name: string, size: number, mediaType = "application/octet-stream"): PendingFile => ({ blob: new Blob([new Uint8Array(size).fill(7)], { type: mediaType }), name, mediaType });

describe("prepareUploads", () => {
  it("sends small files inline and copies big ones in pieces, reporting progress", async () => {
    const { api, uploads } = fakeApi();
    const progress: [number, number][] = [];
    const big = file("big.mov", UPLOAD_CHUNK_BYTES * 2 + 5);
    const result = await prepareUploads([file("a.txt", 3, "text/plain"), big], { api, onProgress: (sent, total) => progress.push([sent, total]) });
    expect(result[0]).toEqual({ kind: "upload", name: "a.txt", mediaType: "text/plain", data: Buffer.alloc(3, 7).toString("base64") });
    expect(result[1]).toEqual({ kind: "staged", name: "big.mov", upload: "u1", size: big.blob.size });
    expect(api.uploadChunk).toHaveBeenCalledTimes(3);
    expect(Buffer.concat(uploads.get("u1")!.data).equals(Buffer.alloc(big.blob.size, 7))).toBe(true);
    const total = big.blob.size;
    expect(progress).toEqual([[0, total], [UPLOAD_CHUNK_BYTES, total], [UPLOAD_CHUNK_BYTES * 2, total], [total, total]]);
  });

  it("copies files in pieces once the message's inline data would get too big", async () => {
    const { api } = fakeApi();
    const count = Math.floor(MAX_INLINE_MESSAGE_BYTES / MAX_INLINE_UPLOAD_BYTES) + 1;
    const result = await prepareUploads(Array.from({ length: count }, (_, i) => file(`${i}.bin`, MAX_INLINE_UPLOAD_BYTES)), { api });
    expect(result.map((u) => u.kind)).toEqual([...Array(count - 1).fill("upload"), "staged"]);
  });

  it("resizes files first when asked", async () => {
    const { api } = fakeApi();
    const resize = vi.fn(async (f: PendingFile) => ({ ...f, blob: new Blob(["x"]) }));
    const [upload] = await prepareUploads([file("shot.png", 10, "image/png")], { api, resize });
    expect(resize).toHaveBeenCalledOnce();
    expect(upload).toMatchObject({ kind: "upload", data: btoa("x") });
  });

  it("deletes what it copied when a piece fails", async () => {
    const { api, uploads } = fakeApi(2);
    await expect(prepareUploads([file("one.bin", MAX_INLINE_UPLOAD_BYTES + 1), file("two.bin", MAX_INLINE_UPLOAD_BYTES + 1)], { api })).rejects.toThrow(/connection lost/);
    expect(api.cancelUpload).toHaveBeenCalledWith("u1");
    await vi.waitFor(() => expect(uploads.size).toBe(0));
  });
});

describe("blobBase64", () => {
  it("reads a blob of any size as base64", async () => {
    const bytes = Buffer.from(Array.from({ length: 100_000 }, (_, i) => i % 256));
    expect(await blobBase64(new Blob([bytes]))).toBe(bytes.toString("base64"));
    expect(await blobBase64(new Blob([]))).toBe("");
  });
});

describe("fitImage", () => {
  it("leaves small images, GIFs and other files as they are", async () => {
    const small = file("a.png", 10, "image/png");
    expect(await fitImage(small, 100)).toBe(small);
    const gif = file("a.gif", 1000, "image/gif");
    expect(await fitImage(gif, 100)).toBe(gif);
    const log = file("a.log", 1000, "text/plain");
    expect(await fitImage(log, 100)).toBe(log);
  });

  it("leaves an image it can't decode as it is", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => Promise.reject(new Error("bad image"))));
    const broken = file("a.png", 1000, "image/png");
    expect(await fitImage(broken, 100)).toBe(broken);
    vi.unstubAllGlobals();
  });

  it("scales an image down until it fits, keeping its format and name", async () => {
    const sizes: number[] = [];
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 4000, height: 3000, close: vi.fn() })));
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        constructor(
          private width: number,
          private height: number,
        ) {}
        getContext() {
          return { drawImage: vi.fn(), imageSmoothingQuality: "low" };
        }
        async convertToBlob({ type }: { type: string }) {
          sizes.push(this.width);
          // Bigger than the limit until it's under 1000 pixels wide.
          return new Blob([new Uint8Array(this.width < 1000 ? 50 : 500)], { type });
        }
      },
    );
    const result = await fitImage(file("photo.jpg", 1000, "image/jpeg"), 100);
    expect(result.name).toBe("photo.jpg");
    expect(result.blob.size).toBe(50);
    expect(result.blob.type).toBe("image/jpeg");
    expect(sizes.at(-1)).toBeLessThan(1000);
    expect(sizes[0]).toBeLessThan(4000);
    vi.unstubAllGlobals();
  });
});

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
