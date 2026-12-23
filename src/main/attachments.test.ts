import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type InlineUpload, MAX_ATTACHMENT_BYTES, type MessageAttachment, UPLOAD_CHUNK_BYTES } from "@shared/types";
import { FakeRunner } from "../sandbox/fakeRunner";
import { makeBackend, makeProject, waitFor } from "../test/helpers";
import { agentInput, MAX_IMAGE_BASE64, MAX_MESSAGE_IMAGES_BASE64, saveAttachments, sniffImageType } from "./attachments";
import { claudeContent } from "./claude/runner";
import type { AgentInput } from "./runner";
import { ImageFiles, safeFileName, UPLOAD_TTL_MS } from "./images";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4c+cOAAWAAr+nwcFpAAAAAElFTkSuQmCC";
const png = (name = "shot.png"): InlineUpload => ({ kind: "upload", name, mediaType: "image/png", data: PNG });
const text = (name: string, contents: string, mediaType = "text/plain"): InlineUpload => ({ kind: "upload", name, mediaType, data: Buffer.from(contents).toString("base64") });

const dirs: string[] = [];
const images = () => {
  const dir = mkdtempSync(join(tmpdir(), "nimis-attachments-"));
  dirs.push(dir);
  return { dir, images: new ImageFiles(dir) };
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("saveAttachments", () => {
  it("saves images the session can take as images, and anything else as a file with its name", () => {
    const { dir, images: files } = images();
    const [image, file] = saveAttachments(files, "t1", [png(), text("notes.md", "# hi", "text/markdown")]);
    expect(image).toEqual({ kind: "image", name: "shot.png", mediaType: "image/png", file: expect.stringMatching(/^[0-9a-f]{64}\.png$/) });
    expect(file).toMatchObject({ kind: "file", name: "notes.md", size: 4 });
    const path = (file as Extract<MessageAttachment, { kind: "file" }>).path;
    expect(path.startsWith(join(dir, "t1", "files"))).toBe(true);
    expect(path.endsWith("/notes.md")).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("# hi");
  });

  it("attaches an image too big for the API, or in a format it doesn't take, as a file", () => {
    const { images: files } = images();
    const big = { ...png("huge.png"), data: PNG.slice(0, 16) + "A".repeat(MAX_IMAGE_BASE64) };
    const svg = text("logo.svg", "<svg/>", "image/svg+xml");
    expect(saveAttachments(files, "t1", [big, svg]).map((a) => a.kind)).toEqual(["file", "file"]);
  });

  it("goes by what an image's bytes are, not the type it was given", () => {
    const { images: files } = images();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]).toString("base64");
    const [misnamed, notAnImage] = saveAttachments(files, "t1", [
      { kind: "upload", name: "shot.png", mediaType: "image/png", data: jpeg },
      { kind: "upload", name: "fake.png", mediaType: "image/png", data: Buffer.from("not a picture").toString("base64") },
    ]);
    expect(misnamed).toMatchObject({ kind: "image", mediaType: "image/jpeg", file: expect.stringMatching(/\.jpg$/) });
    expect(notAnImage).toMatchObject({ kind: "file", name: "fake.png" });
    expect(sniffImageType(PNG)).toBe("image/png");
    expect(sniffImageType(Buffer.from("GIF89a\x01\x00").toString("base64"))).toBe("image/gif");
    expect(sniffImageType(Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 ").toString("base64"))).toBe("image/webp");
    expect(sniffImageType(Buffer.from("RIFF\x10\x00\x00\x00WAVEfmt ").toString("base64"))).toBeNull();
  });

  it("sends at most so much image data in one message as images, and the rest as files", () => {
    const { images: files } = images();
    // A valid PNG header padded out, each just under the per-image limit.
    const big = (n: number): InlineUpload => ({ ...png(`${n}.png`), data: PNG.slice(0, 16) + "A".repeat(MAX_IMAGE_BASE64 - 16 - n * 4) });
    const kinds = saveAttachments(files, "t1", [big(1), big(2), big(3), big(4), big(5)]).map((a) => a.kind);
    expect(kinds).toEqual(["image", "image", "image", "image", "file"]);
    expect(MAX_MESSAGE_IMAGES_BASE64).toBeLessThan(5 * MAX_IMAGE_BASE64);
    // Images a queued message keeps count too: with four kept, a new one goes as a file.
    const kept = saveAttachments(files, "t2", [big(1), big(2), big(3), big(4)]);
    expect(saveAttachments(files, "t2", [...kept, big(5)], kept).map((a) => a.kind)).toEqual(["image", "image", "image", "image", "file"]);
  });

  it("keeps two files of the same name apart, and a name from reaching outside its folder", () => {
    const { dir, images: files } = images();
    const [a, b, c] = saveAttachments(files, "t1", [text("a.txt", "one"), text("a.txt", "two"), text("../../evil.txt", "x")]) as Extract<MessageAttachment, { kind: "file" }>[];
    expect(a.path).not.toBe(b.path);
    expect(readFileSync(a.path, "utf8")).toBe("one");
    expect(readFileSync(b.path, "utf8")).toBe("two");
    expect(dirname(dirname(c.path))).toBe(join(dir, "t1", "files"));
    expect(safeFileName("..")).toBe("file");
    expect(safeFileName("dir\\file?.txt")).toBe("file_.txt");
    // A path in a message is never a mention.
    expect(safeFileName("report @notes.txt")).toBe("report _notes.txt");
    expect(safeFileName("logo@2x.png")).toBe("logo@2x.png");
  });

  it("opens only files attached to the thread", () => {
    const { dir, images: files } = images();
    const [file] = saveAttachments(files, "t1", [text("a.txt", "one")]) as Extract<MessageAttachment, { kind: "file" }>[];
    expect(files.attachedFile("t1", file.path)).toBe(realpathSync(file.path));
    // Another thread's, a path out of the folder, the folder itself, and one that's gone.
    expect(files.attachedFile("t2", file.path)).toBeNull();
    expect(files.attachedFile("t1", join(dir, "t1", "files", "..", "..", "t1", "files", "x", "..", "..", "..", "secret"))).toBeNull();
    expect(files.attachedFile("t1", "/etc/hosts")).toBeNull();
    expect(files.attachedFile("t1", join(dir, "t1", "files"))).toBeNull();
    rmSync(file.path);
    expect(files.attachedFile("t1", file.path)).toBeNull();
  });

  it("keeps attachments a message already has, and refuses ones it doesn't", () => {
    const { images: files } = images();
    const current = saveAttachments(files, "t1", [png(), text("a.txt", "one")]);
    expect(saveAttachments(files, "t1", [current[1], text("b.txt", "two")], current).map((a) => a.name)).toEqual(["a.txt", "b.txt"]);
    const forged: MessageAttachment = { kind: "file", name: "passwd", size: 1, path: "/etc/passwd" };
    expect(() => saveAttachments(files, "t1", [forged], current)).toThrow(/isn't one this message has/);
  });

  it("refuses too many attachments, ones too big, and data that isn't base64, before saving any", () => {
    const { dir, images: files } = images();
    expect(() => saveAttachments(files, "t1", Array.from({ length: 51 }, (_, i) => text(`${i}.txt`, "x")))).toThrow(/at most 50/);
    expect(() => saveAttachments(files, "t1", [text("ok.txt", "x"), { ...png(), data: "not base64!" }])).toThrow(/couldn't be read/);
    expect(() => saveAttachments(files, "t1", [text("ok.txt", "x"), { ...png("big.bin"), mediaType: "", data: "A".repeat(12 * 1024 * 1024) }])).toThrow(/too big to send in one piece/);
    expect(existsSync(join(dir, "t1"))).toBe(false);
    expect(() => saveAttachments(null, "t1", [png()])).toThrow(/can't be saved/);
  });
});

describe("staged uploads", () => {
  const stage = (files: ImageFiles, contents: string) => {
    const id = files.startUpload(Buffer.byteLength(contents));
    if (contents) files.uploadChunk(id, 0, Buffer.from(contents));
    return id;
  };

  it("copies a big file in pieces, then attaches it as a file in the thread's folder", () => {
    const { dir, images: files } = images();
    const id = files.startUpload(6);
    expect(existsSync(join(dir, ".uploads", id))).toBe(true);
    files.uploadChunk(id, 0, Buffer.from("abc"));
    expect(files.uploadReady(id)).toBe(false);
    files.uploadChunk(id, 3, Buffer.from("def"));
    expect(files.uploadReady(id)).toBe(true);
    const [file] = saveAttachments(files, "t1", [{ kind: "staged", name: "../big.log", upload: id, size: 999 }]) as Extract<MessageAttachment, { kind: "file" }>[];
    // Its size is what was sent, not what the composer said.
    expect(file).toMatchObject({ kind: "file", name: "../big.log", size: 6 });
    expect(dirname(dirname(file.path))).toBe(join(dir, "t1", "files"));
    expect(readFileSync(file.path, "utf8")).toBe("abcdef");
    expect(existsSync(join(dir, ".uploads", id))).toBe(false);
    expect(files.attachedFile("t1", file.path)).toBe(realpathSync(file.path));
    // Only once.
    expect(() => saveAttachments(files, "t2", [{ kind: "staged", name: "again.log", upload: id, size: 6 }])).toThrow(/didn't finish uploading/);
  });

  it("leaves an upload to attach again when another attachment can't be saved, and refuses one listed twice", () => {
    const { dir, images: files } = images();
    const id = stage(files, "big");
    vi.spyOn(files, "saveFile").mockImplementation(() => {
      throw new Error("ENOSPC");
    });
    expect(() => saveAttachments(files, "t1", [{ kind: "staged", name: "big.log", upload: id, size: 3 }, text("small.txt", "x")])).toThrow(/ENOSPC/);
    expect(files.uploadReady(id)).toBe(true);
    expect(existsSync(join(dir, "t1", "files", id))).toBe(false);
    vi.restoreAllMocks();
    expect(() => saveAttachments(files, "t1", [{ kind: "staged", name: "a", upload: id, size: 3 }, { kind: "staged", name: "b", upload: id, size: 3 }])).toThrow(/attached twice/);
    expect(files.uploadReady(id)).toBe(true);
    // In order, whichever were saved first.
    expect(saveAttachments(files, "t1", [{ kind: "staged", name: "big.log", upload: id, size: 3 }, text("small.txt", "x")]).map((a) => a.name)).toEqual(["big.log", "small.txt"]);
  });

  it("removes the uploads it already moved when moving a later one fails", () => {
    const { dir, images: files } = images();
    const first = stage(files, "one");
    const second = stage(files, "two");
    const take = files.takeUpload.bind(files);
    vi.spyOn(files, "takeUpload").mockImplementation((threadId, id, name) => {
      if (id === second) throw new Error("EXDEV");
      return take(threadId, id, name);
    });
    expect(() =>
      saveAttachments(files, "t1", [
        { kind: "staged", name: "one.log", upload: first, size: 3 },
        { kind: "staged", name: "two.log", upload: second, size: 3 },
      ]),
    ).toThrow(/EXDEV/);
    vi.restoreAllMocks();
    expect(existsSync(join(dir, "t1", "files", first))).toBe(false);
  });

  it("attaches an empty file", () => {
    const { images: files } = images();
    const [file] = saveAttachments(files, "t1", [{ kind: "staged", name: "empty", upload: stage(files, ""), size: 0 }]);
    expect(file).toMatchObject({ kind: "file", size: 0 });
  });

  it("refuses pieces out of order, too many bytes, unknown uploads and sizes past the limit", () => {
    const { images: files } = images();
    const id = files.startUpload(4);
    expect(() => files.uploadChunk(id, 2, Buffer.from("ab"))).toThrow(/out of order/);
    expect(() => files.uploadChunk(id, 0, Buffer.from("abcde"))).toThrow(/bigger than it said/);
    expect(() => files.uploadChunk(id, 0, Buffer.alloc(0))).toThrow(/wrong size/);
    expect(() => files.uploadChunk(id, 0, Buffer.alloc(UPLOAD_CHUNK_BYTES + 1))).toThrow(/wrong size/);
    expect(() => files.uploadChunk("../../etc/passwd", 0, Buffer.from("x"))).toThrow(/isn't one Nimis has/);
    expect(() => files.startUpload(MAX_ATTACHMENT_BYTES + 1)).toThrow(/too big/);
    expect(() => files.startUpload(-1)).toThrow(/whole number/);
    expect(() => files.startUpload(1.5)).toThrow(/whole number/);
    // An unfinished one, or one never started, can't be attached, and nothing is saved.
    expect(() => saveAttachments(files, "t1", [text("a.txt", "x"), { kind: "staged", name: "half.bin", upload: id, size: 4 }])).toThrow(/half.bin didn't finish uploading/);
    expect(() => saveAttachments(files, "t1", [{ kind: "staged", name: "x", upload: "nope", size: 1 }])).toThrow(/didn't finish/);
  });

  it("deletes cancelled uploads, ones left untouched for a day, and an earlier run's", () => {
    let now = 1_000;
    const { dir } = images();
    const fresh = new ImageFiles(dir, () => now);
    const cancelled = stage(fresh, "a");
    fresh.cancelUpload(cancelled);
    expect(existsSync(join(dir, ".uploads", cancelled))).toBe(false);
    expect(fresh.uploadReady(cancelled)).toBe(false);
    fresh.cancelUpload("unknown");
    const stale = stage(fresh, "b");
    now += UPLOAD_TTL_MS + 1;
    const kept = stage(fresh, "c");
    expect(fresh.uploadReady(stale)).toBe(false);
    expect(existsSync(join(dir, ".uploads", stale))).toBe(false);
    expect(fresh.uploadReady(kept)).toBe(true);
    // Nimis starting again: nothing can attach what's there now.
    new ImageFiles(dir);
    expect(existsSync(join(dir, ".uploads"))).toBe(false);
  });

  it("resizes images by default, which can be turned off", async () => {
    const t = await makeProject();
    expect(t.backend.getSettings().resizeImages).toBe(true);
    await t.backend.updateSettings({ resizeImages: false });
    expect(t.backend.getSettings().resizeImages).toBe(false);
    await expect(t.backend.updateSettings({ resizeImages: "no" as unknown as boolean })).rejects.toThrow(/on or off/);
  });

  it("goes through the backend's calls", async () => {
    const t = await makeProject();
    const id = t.backend.startUpload(5);
    expect(() => t.backend.uploadChunk(id, 0, "not base64!")).toThrow(/couldn't be read/);
    t.backend.uploadChunk(id, 0, Buffer.from("hello").toString("base64"));
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", attachments: [{ kind: "staged", name: "big.log", upload: id, size: 5 }], workspace: "local" });
    await waitFor(() => t.results(thread.id).length === 1, "the first turn");
    const event = t.backend.getEvents(thread.id).find((e) => e.event.kind === "user")!.event;
    const attached = (event.kind === "user" ? event.attachments?.[0] : undefined) as Extract<MessageAttachment, { kind: "file" }>;
    expect(attached).toMatchObject({ kind: "file", name: "big.log", size: 5 });
    expect(readFileSync(attached.path, "utf8")).toBe("hello");
    const other = t.backend.startUpload(1);
    t.backend.cancelUpload(other);
    expect(() => t.backend.uploadChunk(other, 0, "eA==")).toThrow(/isn't one Nimis has/);
  });
});

describe("agentInput", () => {
  it("is the text alone without attachments", () => {
    expect(agentInput("hi", undefined, null, "t1")).toEqual({ text: "hi", images: [] });
    expect(agentInput("hi", [], null, "t1")).toEqual({ text: "hi", images: [] });
  });

  it("sends images as images, and the text with the files' paths", () => {
    const { images: files } = images();
    const attachments = saveAttachments(files, "t1", [png(), text("a.txt", "one")]);
    const path = (attachments[1] as Extract<MessageAttachment, { kind: "file" }>).path;
    expect(agentInput("look", attachments, files, "t1")).toEqual({
      text: `look\n\nAttached file (read it from here):\n- ${path}`,
      images: [{ mediaType: "image/png", data: PNG }],
    });
    // An image alone needs no text.
    expect(agentInput("", attachments.slice(0, 1), files, "t1")).toEqual({ text: "", images: [{ mediaType: "image/png", data: PNG }] });
  });

  it("says which images it no longer has, rather than sending nothing", () => {
    const { images: files } = images();
    const attachments = saveAttachments(files, "t1", [png()]);
    files.removeThread("t1");
    expect(agentInput("", attachments, files, "t1")).toEqual({ text: "(Attached an image that Nimis no longer has: shot.png.)", images: [] });
  });
});

describe("claudeContent", () => {
  it("sends text alone as a string, and images as image blocks before the text", () => {
    expect(claudeContent({ text: "hi", images: [] })).toBe("hi");
    expect(claudeContent({ text: "look", images: [{ mediaType: "image/png", data: PNG }] })).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
      { type: "text", text: "look" },
    ]);
    expect(claudeContent({ text: "", images: [{ mediaType: "image/png", data: PNG }] })).toEqual([{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }]);
  });
});

describe("attachments in a thread", () => {
  /** What each session was sent, in order. */
  const spySends = () => {
    const sent: AgentInput[] = [];
    const original = FakeRunner.prototype.send;
    vi.spyOn(FakeRunner.prototype, "send").mockImplementation(function (this: FakeRunner, content, uuid, priority) {
      sent.push(content);
      original.call(this, content, uuid, priority);
    });
    return sent;
  };
  const blockTypes = (input: AgentInput | undefined) => (input ? [...input.images.map(() => "image"), ...(input.text ? ["text"] : [])].join(",") : undefined);

  it("sends a new thread's attachments with its first message, and shows them on it", async () => {
    const sent = spySends();
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "what's wrong here?", attachments: [png()], workspace: "local" });
    await waitFor(() => t.results(thread.id).length === 1, "the first turn");
    expect(blockTypes(sent[0])).toBe("image,text");
    const first = t.backend.getEvents(thread.id)[0].event;
    expect(first).toMatchObject({ kind: "user", text: "what's wrong here?", attachments: [{ kind: "image", name: "shot.png" }] });
    // The timeline reads the image back as it reads a tool's.
    const file = (first.kind === "user" && first.attachments?.[0].kind === "image" && first.attachments[0].file) || "";
    expect(t.backend.toolImage(thread.id, file)).toBe(`data:image/png;base64,${PNG}`);
  });

  it("sends a new worktree thread's attachments once its worktree is set up", async () => {
    const sent = spySends();
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "what's wrong here?", attachments: [png()], workspace: "worktree" });
    await waitFor(() => t.results(thread.id).length === 1, "the first turn", 20_000);
    expect(t.thread(thread.id)!.worktreePath).not.toBeNull();
    expect(blockTypes(sent[0])).toBe("image,text");
  });

  it("sends a new worktree thread's attachments when it's set up again after a quit cut setup off", async () => {
    const sent = spySends();
    const t = await makeProject();
    // Blocks the first time it runs, until the quit kills it.
    const runs = join(t.dir, "runs");
    t.backend.updateProject(t.project.id, { setupScript: `echo run >> "${runs}"; [ $(wc -l < "${runs}") -ge 2 ] || exec sleep 60` });
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "and here?", attachments: [png()], workspace: "worktree" });
    await waitFor(() => existsSync(runs) && t.statusOf(thread.id) === "setting-up", "the setup script to start", 20_000);
    t.backend.shutdown();
    await new Promise((r) => setTimeout(r, 20));
    const second = await makeBackend(t.dir);
    await second.backend.resumeInterrupted();
    await waitFor(() => second.results(thread.id).length === 1, "the first turn after setting up again", 20_000);
    expect(sent.map(blockTypes)).toEqual(["image,text"]);
  });

  it("leaves nothing behind when a new thread's attachments are refused", async () => {
    const t = await makeProject();
    await expect(t.backend.createThread({ projectId: t.project.id, prompt: "hi", attachments: [{ ...png(), data: "%%%" }], workspace: "local" })).rejects.toThrow(/couldn't be read/);
    expect(t.backend.listThreads()).toEqual([]);
  });

  it("sends a message that's only attachments, and refuses an empty one", async () => {
    const sent = spySends();
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local" });
    await waitFor(() => t.results(thread.id).length === 1, "the first turn");
    t.backend.sendMessage(thread.id, "  ", undefined, [text("log.txt", "boom")]);
    await waitFor(() => t.results(thread.id).length === 2, "the second turn");
    expect(sent[1]).toEqual({ origin: expect.stringContaining("Non-user input. Check the current assignment."), sent: expect.stringMatching(/^From Nimis: Sent /), preferences: undefined, text: expect.stringMatching(/^Attached file \(read it from here\):\n- .*\/log\.txt$/), images: [] });
    t.backend.sendMessage(thread.id, "  ");
    expect(t.backend.getEvents(thread.id).filter((e) => e.event.kind === "user")).toHaveLength(2);
  });

  it("keeps a queued message's attachments, lets an edit change them, and sends them when its turn comes", async () => {
    const sent = spySends();
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "slow one", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "running", "the turn to start");
    t.backend.sendMessage(thread.id, "with these", undefined, [png("a.png"), text("b.txt", "b")]);
    const [queued] = t.backend.getQueue(thread.id).items;
    expect(queued.attachments.map((a) => a.name)).toEqual(["a.png", "b.txt"]);
    // Survives a restart of the store, as everything queued does.
    expect(t.store.getQueued(queued.id)?.attachments).toEqual(queued.attachments);

    t.backend.updateQueuedMessage(queued.id, { editor: "w", editing: true });
    // A big file copied ahead in pieces joins the ones it keeps.
    const big = t.backend.startUpload(3);
    t.backend.uploadChunk(big, 0, Buffer.from("big").toString("base64"));
    t.backend.updateQueuedMessage(queued.id, { editor: "w", text: "with these", attachments: [queued.attachments[1], png("c.png"), { kind: "staged", name: "d.log", upload: big, size: 3 }] });
    const edited = t.backend.getQueue(thread.id).items[0];
    expect(edited.attachments.map((a) => a.name)).toEqual(["b.txt", "c.png", "d.log"]);
    const staged = edited.attachments[2] as Extract<MessageAttachment, { kind: "file" }>;
    expect(dirname(dirname(staged.path))).toBe(join(t.dir, "images", thread.id, "files"));
    expect(readFileSync(staged.path, "utf8")).toBe("big");
    // An editor that was taken over can't save attachments any more than text.
    t.backend.updateQueuedMessage(queued.id, { editor: "other", editing: true });
    expect(() => t.backend.updateQueuedMessage(queued.id, { editor: "w", attachments: [] })).toThrow(/another window/);
    t.backend.updateQueuedMessage(queued.id, { editor: "w", editing: true });
    // Taking every attachment and the text away would leave nothing to send.
    expect(() => t.backend.updateQueuedMessage(queued.id, { editor: "w", text: "", attachments: [] })).toThrow(/empty/);
    t.backend.updateQueuedMessage(queued.id, { editor: "w", editing: false });

    await waitFor(() => t.results(thread.id).length === 2, "the queued message's turn");
    expect(blockTypes(sent[1])).toBe("image,text");
    const stored = t.backend.getEvents(thread.id).findLast((e) => e.event.kind === "user")!.event;
    expect(stored.kind === "user" && stored.attachments?.map((a) => a.name)).toEqual(["b.txt", "c.png", "d.log"]);
  });

  it("deletes a thread's attachments with it", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", attachments: [text("a.txt", "one")], workspace: "local" });
    await waitFor(() => t.results(thread.id).length === 1, "the first turn");
    const first = t.backend.getEvents(thread.id)[0].event;
    const path = first.kind === "user" && first.attachments?.[0].kind === "file" ? first.attachments[0].path : "";
    expect(existsSync(path)).toBe(true);
    await t.backend.deleteThread(thread.id, false);
    expect(existsSync(path)).toBe(false);
  });

  it("sends a message's attachments again when nimis restarts before the session got it", async () => {
    const sent = spySends();
    const first = await makeProject();
    const thread = await first.backend.createThread({ projectId: first.project.id, prompt: "a slow one", workspace: "local" });
    await waitFor(() => first.thread(thread.id)!.sessionId !== null, "the session to start");
    first.backend.sendMessage(thread.id, "and look at this", undefined, [png()]);
    await first.backend.sendQueuedMessage(first.backend.getQueue(thread.id).items[0].id, "steer");
    first.backend.shutdown();
    await new Promise((r) => setTimeout(r, 20));

    const second = await makeBackend(first.dir);
    sent.length = 0;
    await second.backend.resumeInterrupted();
    // The hidden note mentions a tool call, which sets the fake agent asking to run one.
    await waitFor(() => {
      for (const a of second.backend.pendingApprovals()) second.backend.resolveApproval(a.id, true);
      return second.statusOf(thread.id) === "idle";
    }, "the resumed turn");
    // The hidden note, then the follow-up as it was sent, image and all.
    expect(sent.map(blockTypes)).toEqual(["text", "image,text"]);
  });
});
