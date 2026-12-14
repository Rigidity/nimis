import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttachmentUpload, MessageAttachment } from "@shared/types";
import { FakeRunner } from "../sandbox/fakeRunner";
import { makeBackend, makeProject, waitFor } from "../test/helpers";
import { agentInput, MAX_IMAGE_BASE64, MAX_MESSAGE_IMAGES_BASE64, saveAttachments, sniffImageType } from "./attachments";
import { claudeContent } from "./claude/runner";
import type { AgentInput } from "./runner";
import { ImageFiles, safeFileName } from "./images";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4c+cOAAWAAr+nwcFpAAAAAElFTkSuQmCC";
const png = (name = "shot.png"): AttachmentUpload => ({ kind: "upload", name, mediaType: "image/png", data: PNG });
const text = (name: string, contents: string, mediaType = "text/plain"): AttachmentUpload => ({ kind: "upload", name, mediaType, data: Buffer.from(contents).toString("base64") });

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
    const big = (n: number): AttachmentUpload => ({ ...png(`${n}.png`), data: PNG.slice(0, 16) + "A".repeat(MAX_IMAGE_BASE64 - 16 - n * 4) });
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
    expect(() => saveAttachments(files, "t1", Array.from({ length: 21 }, (_, i) => text(`${i}.txt`, "x")))).toThrow(/at most 20/);
    expect(() => saveAttachments(files, "t1", [text("ok.txt", "x"), { ...png(), data: "not base64!" }])).toThrow(/couldn't be read/);
    expect(() => saveAttachments(files, "t1", [text("ok.txt", "x"), { ...png("big.bin"), mediaType: "", data: "A".repeat(44 * 1024 * 1024) }])).toThrow(/too big/);
    expect(existsSync(join(dir, "t1"))).toBe(false);
    expect(() => saveAttachments(null, "t1", [png()])).toThrow(/can't be saved/);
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
    expect(sent[1]).toEqual({ text: expect.stringMatching(/^Attached file \(read it from here\):\n- .*\/log\.txt$/), images: [] });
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
    t.backend.updateQueuedMessage(queued.id, { editor: "w", text: "with these", attachments: [queued.attachments[1], png("c.png")] });
    const edited = t.backend.getQueue(thread.id).items[0];
    expect(edited.attachments.map((a) => a.name)).toEqual(["b.txt", "c.png"]);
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
    expect(stored.kind === "user" && stored.attachments?.map((a) => a.name)).toEqual(["b.txt", "c.png"]);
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
