import { describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { MAX_IMAGE_BYTES, MAX_INLINE_UPLOAD_BYTES, UPLOAD_CHUNK_BYTES } from "@shared/types";
import { blobBase64, cancelStaged, fileSize, fitImage, inlineBytesOf, MAX_INLINE_MESSAGE_BYTES, type PendingFile, pendingUploads, prepareUploads, sendError, showSendFailure, SendsInFlight, sendWithUploads, totalProgress, type UploadApi } from "./attachmentFiles";

/** An UploadApi that keeps what it's sent, failing the chunk call `failAt` if given. */
function fakeApi(failAt?: number) {
  const uploads = new Map<string, { size: number; data: Buffer[] }>();
  let calls = 0;
  const api: UploadApi = {
    startUpload: vi.fn(async (size: number) => {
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

  it("deletes everything it copied when a piece fails, including files already finished", async () => {
    // one.bin takes three pieces; the fifth call is two.bin's second.
    const { api, uploads } = fakeApi(5);
    const size = UPLOAD_CHUNK_BYTES * 2 + 1;
    await expect(prepareUploads([file("one.bin", size), file("two.bin", size)], { api })).rejects.toThrow(/connection lost/);
    expect(api.cancelUpload).toHaveBeenCalledWith("u1");
    expect(api.cancelUpload).toHaveBeenCalledWith("u2");
    await vi.waitFor(() => expect(uploads.size).toBe(0));
  });

  it("stops between pieces when aborted, deleting what it copied", async () => {
    const { api } = fakeApi();
    const controller = new AbortController();
    const first = file("a.mov", MAX_INLINE_UPLOAD_BYTES + 1);
    const copying = prepareUploads([first, file("b.mov", UPLOAD_CHUNK_BYTES * 3)], {
      api,
      signal: controller.signal,
      // Closed once the first file is copied, before the second's first piece.
      onProgress: (sent) => sent === first.blob.size && controller.abort(),
    });
    await expect(copying).rejects.toThrow();
    expect(api.uploadChunk).toHaveBeenCalledTimes(3);
    // The second file isn't started.
    expect(api.startUpload).toHaveBeenCalledTimes(1);
    expect(api.cancelUpload).toHaveBeenCalledWith("u1");
  });

  it("deletes the copy when cancelled during its last piece, and sends nothing inline once cancelled", async () => {
    const { api } = fakeApi();
    const controller = new AbortController();
    const big = file("a.mov", MAX_INLINE_UPLOAD_BYTES + 1);
    // Cancelled while the last piece is on its way.
    vi.mocked(api.uploadChunk).mockImplementation(async (_id, offset) => {
      if (offset + UPLOAD_CHUNK_BYTES >= big.blob.size) controller.abort();
    });
    await expect(prepareUploads([big], { api, signal: controller.signal })).rejects.toThrow(/abort/i);
    expect(api.cancelUpload).toHaveBeenCalledWith("u1");
    // Already cancelled: not even a small file is read.
    await expect(prepareUploads([file("a.txt", 3, "text/plain")], { api, signal: controller.signal })).rejects.toBe(controller.signal.reason);
    expect(api.startUpload).toHaveBeenCalledTimes(1);
  });

  it("stops between images being resized when cancelled, before copying anything", async () => {
    const { api } = fakeApi();
    const controller = new AbortController();
    const resize = vi.fn(async (f: PendingFile) => {
      controller.abort();
      return f;
    });
    await expect(prepareUploads([file("a.png", 10, "image/png"), file("b.png", 10, "image/png")], { api, resize, signal: controller.signal })).rejects.toThrow(/abort/i);
    expect(resize).toHaveBeenCalledTimes(1);
    expect(api.startUpload).not.toHaveBeenCalled();
  });

  it("counts what the message already sends inline against its budget", async () => {
    const { api } = fakeApi();
    const [upload] = await prepareUploads([file("a.bin", 10)], { api, inlineBytes: MAX_INLINE_MESSAGE_BYTES - 5 });
    expect(upload.kind).toBe("staged");
    expect(inlineBytesOf([{ kind: "upload", name: "a", mediaType: "", data: btoa("abcd") }, { kind: "staged", name: "b", upload: "u", size: 99 }])).toBe(4);
  });
});

describe("pendingUploads", () => {
  const withSettings = (resizeImages: boolean) => ({ ...fakeApi().api, getSettings: vi.fn(async () => ({ resizeImages }) as Awaited<ReturnType<import("@shared/types").NimisApi["getSettings"]>>) });
  const hugePng = () => file("huge.png", MAX_IMAGE_BYTES + 1, "image/png");

  it("resizes an image too big to send as one while the setting is on", async () => {
    const api = withSettings(true);
    const bitmap = vi.fn(async () => Promise.reject(new Error("undecodable")));
    vi.stubGlobal("createImageBitmap", bitmap);
    await pendingUploads([hugePng()], { api });
    expect(bitmap).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it("leaves it at full resolution while the setting is off", async () => {
    const api = withSettings(false);
    const bitmap = vi.fn();
    vi.stubGlobal("createImageBitmap", bitmap);
    const [upload] = await pendingUploads([hugePng()], { api });
    expect(bitmap).not.toHaveBeenCalled();
    expect(upload).toMatchObject({ kind: "upload", name: "huge.png" });
    vi.unstubAllGlobals();
  });

  it("doesn't read settings when no image needs resizing", async () => {
    const api = withSettings(true);
    await pendingUploads([file("small.png", MAX_IMAGE_BYTES, "image/png"), file("big.log", MAX_IMAGE_BYTES + 1, "text/plain")], { api });
    expect(api.getSettings).not.toHaveBeenCalled();
  });
});

describe("sendWithUploads", () => {
  it("deletes the copied files when sending fails, and leaves them when it works", async () => {
    const { api } = fakeApi();
    const uploads = [{ kind: "upload" as const, name: "a", mediaType: "", data: "" }, { kind: "staged" as const, name: "b", upload: "u7", size: 1 }];
    await expect(sendWithUploads(api, async () => uploads, async () => Promise.reject(new Error("thread gone")))).rejects.toThrow(/thread gone/);
    expect(api.cancelUpload).toHaveBeenCalledTimes(1);
    expect(api.cancelUpload).toHaveBeenCalledWith("u7");
    vi.mocked(api.cancelUpload).mockClear();
    expect(await sendWithUploads(api, async () => uploads, async (sent) => sent.length)).toBe(2);
    expect(api.cancelUpload).not.toHaveBeenCalled();
    cancelStaged(api, ["u9"]);
    expect(api.cancelUpload).toHaveBeenCalledWith("u9");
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

describe("fileSize", () => {
  it("says a size in the largest unit that keeps it readable", () => {
    expect(fileSize(820)).toBe("820 B");
    expect(fileSize(14 * 1024)).toBe("14 KB");
    expect(fileSize(3.2 * 1024 * 1024)).toBe("3.2 MB");
  });
});

describe("SendsInFlight", () => {
  it("holds a composer's next send back until its last one is done, and keeps its progress meanwhile", () => {
    const sends = new SendsInFlight();
    const changed = vi.fn();
    const unsubscribe = sends.subscribe(changed);
    expect(sends.get("thread:a")).toBeUndefined();
    expect(sends.start("thread:a")).toBe(true);
    expect(sends.get("thread:a")).toEqual({ progress: null, cancel: "available" });
    // Another submit from the same composer, as from one opened again mid-copy, is refused.
    expect(sends.start("thread:a")).toBe(false);
    // Other composers aren't held back.
    expect(sends.start("thread:b")).toBe(true);
    sends.progress("thread:a", { sent: 4, total: 10 });
    expect(sends.get("thread:a")).toEqual({ progress: { sent: 4, total: 10 }, cancel: "available" });
    sends.finish("thread:a");
    expect(sends.get("thread:a")).toBeUndefined();
    // Progress after it's done (a late callback) doesn't bring it back.
    sends.progress("thread:a", { sent: 10, total: 10 });
    expect(sends.get("thread:a")).toBeUndefined();
    expect(sends.start("thread:a")).toBe(true);
    expect(changed).toHaveBeenCalledTimes(5);
    unsubscribe();
    sends.finish("thread:a");
    expect(changed).toHaveBeenCalledTimes(5);
  });
});

describe("SendsInFlight cancel", () => {
  it("cancels only while the send can still be stopped, and only the send it's for", () => {
    const sends = new SendsInFlight();
    expect(sends.signal("thread:a")).toBeUndefined();
    sends.start("thread:a");
    sends.start("thread:b");
    const a = sends.signal("thread:a")!;
    sends.cancel("thread:a");
    expect(a.aborted).toBe(true);
    expect(sends.get("thread:a")?.cancel).toBe("requested");
    // Too late to hand it to the backend once cancelled.
    expect(sends.commit("thread:a")).toBe(false);
    expect(sends.signal("thread:b")!.aborted).toBe(false);
    // Once handed to the backend, Cancel does nothing.
    const b = sends.signal("thread:b")!;
    expect(sends.commit("thread:b")).toBe(true);
    expect(sends.get("thread:b")?.cancel).toBe("too-late");
    sends.cancel("thread:b");
    expect(b.aborted).toBe(false);
    expect(sends.get("thread:b")?.cancel).toBe("too-late");
    sends.finish("thread:a");
    expect(sends.signal("thread:a")).toBeUndefined();
    // A new send starts with a fresh signal.
    sends.start("thread:a");
    expect(sends.signal("thread:a")!.aborted).toBe(false);
  });
});

describe("sendError", () => {
  it("says to attach the files again only when the composer that held them was closed", () => {
    const err = new Error("Error invoking remote method 'nimis:call': Error: The thread was deleted.");
    expect(sendError(err, ["file"], { current: true }).message).toBe("The thread was deleted.");
    expect(sendError(err, [], { current: false }).message).toBe("The thread was deleted.");
    expect(sendError(err, ["file"], { current: false }).message).toBe("The thread was deleted. Attach the files again.");
    // Not twice.
    expect(sendError(new Error("big.log didn't finish uploading. Attach it again."), ["file"], { current: false }).message).toBe("big.log didn't finish uploading. Attach it again.");
  });
});

describe("showSendFailure", () => {
  it("says nothing about a cancel, unless the files it dropped need attaching again, and reports any other error", () => {
    const info = vi.spyOn(toast, "info").mockImplementation(() => "");
    const error = vi.spyOn(toast, "error").mockImplementation(() => "");
    const controller = new AbortController();
    controller.abort();
    showSendFailure(controller.signal.reason, controller.signal, ["file"], { current: true });
    expect(info).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    showSendFailure(controller.signal.reason, controller.signal, ["file"], { current: false });
    expect(info).toHaveBeenCalledWith("Sending cancelled. Attach the files again to send them.");
    // Cancel was pressed, but the send failed for another reason: that's still reported.
    showSendFailure(new Error("The thread was deleted."), controller.signal, [], { current: true });
    expect(error).toHaveBeenCalledWith("The thread was deleted.");
    vi.restoreAllMocks();
  });
});

describe("totalProgress", () => {
  it("adds up several copies, preparing until one has something to copy", () => {
    expect(totalProgress([])).toEqual({ sent: 0, total: 0 });
    expect(totalProgress([{ sent: 0, total: 0 }, { sent: 0, total: 0 }])).toEqual({ sent: 0, total: 0 });
    expect(totalProgress([{ sent: 4, total: 10 }, { sent: 0, total: 0 }, { sent: 1, total: 6 }])).toEqual({ sent: 5, total: 16 });
  });
});
