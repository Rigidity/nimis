// Images on the dashboard by file path: any turn, earlier ones again, and what an update keeps.
import { mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { forkPoints } from "@shared/forks";
import { NO_PROJECT } from "@shared/types";
import { holdNextTurn, makeBackend, makeProject, waitFor } from "../test/helpers";
import { setup as linkedPair } from "../test/pairedDesktops";
import { feedSdk } from "../test/sdkEvents";
import { createHandlers } from "./api";
import { quotesDashboard } from "./dashboardText";
import { fileOwners, UNKNOWN_OWNER } from "./fileOwners";
import { ImageFiles } from "./images";
import { MAX_PREVIEW_IMAGE } from "./localLink";
import { nimisMcp, type NimisToolName } from "./mcp";
import { pathsFor } from "./questionImages";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4c+cOAAWAAr+nwcFpAAAAAElFTkSuQmCC", "base64");
/** A different image for each name. */
const png = (name: string) => Buffer.concat([PNG, Buffer.from(name)]);
const url = (name: string) => `data:image/png;base64,${png(name).toString("base64")}`;
const ask = {
  question: "Which toolbar should we use?", context: "Both fit on a phone.", recommended: "Blue", why: "It matches.", held: "The toolbar",
  options: [{ label: "Blue", consequence: "Matches the logo." }, { label: "Green", consequence: "Stands out." }],
};
const result = { title: "Toolbars compared", text: "Blue reads best.", choices: ["Use blue"] };
type Test = Awaited<ReturnType<typeof makeProject>>;

const caller = (t: Pick<Test, "backend">, thread: string) => async (name: NimisToolName, input: object) => {
  const { content: [{ text }], isError } = await nimisMcp(t.backend, thread).call(name, input as Record<string, unknown>);
  return isError ? { error: text } : JSON.parse(text);
};

async function setup() {
  const t = await makeProject();
  await t.backend.updateSettings({ questionModes: { agents: "decide", own: "dashboard" } });
  const start = async (extra: Partial<Parameters<Test["backend"]["createThread"]>[0]> = {}) => {
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions", ...extra });
    await waitFor(() => t.statusOf(id) === "idle", "idle");
    return id;
  };
  const file = (name: string, data = png(name)) => {
    const path = join(t.dir, name);
    writeFileSync(path, data);
    return path;
  };
  const shown = (itemId: string) => Object.fromEntries((t.store.dashboard.get(itemId)!.images ?? []).map(({ file: name, option }) =>
    [option ?? "question", t.backend.toolImage(t.store.dashboard.get(itemId)!.threadId!, name)]));
  const id = await start();
  // Without what else can change meanwhile, such as the thread's title.
  const cards = () => t.store.dashboard.open().map(({ id, revision, body, images }) => ({ id, revision, body, images }));
  return { ...t, id, start, file, shown, cards, call: caller(t, id) };
}

const toolResult = (data: Buffer, toolId = "shot", agent: string | null = null) => ({ type: "user", parent_tool_use_id: agent, message: { role: "user", content: [
  { type: "tool_result", tool_use_id: toolId, content: [{ type: "image", mimeType: "image/png", data: data.toString("base64") }] },
] } });

it("takes files by path in a turn a background task started, and keeps its own copy", async () => {
  const t = await setup();
  // The session reports back by itself, answering no message. This is where agents were refused.
  feedSdk(t.backend, t.id, { type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: "The build is done." }] } });
  expect(t.statusOf(t.id)).toBe("running");
  const [both, blue] = [t.file("both toolbars.png"), t.file("100% #1?.png")];
  const numbered = await t.call("ask_user", { ...ask, image: { source: "tool", number: 1, alt: "Both" } });
  expect(numbered.error).toMatch(/active turn started by a message.*path instead.*current_thread/);
  const { itemId, images } = await t.call("ask_user", { ...ask, image: { path: both, alt: "Both" }, options: [{ ...ask.options[0], image: { path: blue, alt: "Blue" } }, ask.options[1]] });
  expect(images).toEqual({ question: "saved", options: ["saved", "none"] });
  const says = async (context: string, extra = {}) => (await t.call("ask_user", { ...ask, itemId, context, ...extra })).warning;
  expect(await says("The image above is the one we have.")).toMatch(/image shows below/);
  expect(await says("Put the preview above or below the text. Images above that size fail.")).toBeUndefined();
  const demo = await t.call("share_outcome", { ...result, image: { path: both, alt: "Both" } });
  expect(demo).toEqual({ itemId: expect.any(String), image: "saved" });
  rmSync(both);
  rmSync(blue);
  // Neither the files nor this run of Nimis is needed any more.
  await t.backend.shutdown();
  const { backend, store } = await makeBackend(t.dir);
  const [question, outcome] = [itemId, demo.itemId].map((item) => store.dashboard.get(item)!);
  expect(question.images!.map((i) => [i.option, backend.toolImage(t.id, i.file)])).toEqual([[null, url("both toolbars.png")], ["Blue", url("100% #1?.png")]]);
  expect(outcome.body).not.toHaveProperty("experience");
  expect(backend.toolImage(t.id, outcome.images![0].file)).toBe(url("both toolbars.png"));
  expect((await caller({ backend }, t.id)("list_dashboard", {})).items).toMatchObject([{ images }, { image: "saved" }]);
});

it("reads a path however it's written, and says why one can't be used without changing anything", async () => {
  const t = await setup();
  const path = t.file("a b.png");
  const given = (input: object) => t.call("ask_user", { ...ask, image: { alt: "A", ...input } });
  const { itemId } = await given({ path });
  for (const same of [path.replaceAll(" ", "%20"), pathToFileURL(path).href, join(t.dir, "x", "..").concat("/./a b.png")]) expect(await given({ path: same }), same).toMatchObject({ itemId });
  writeFileSync(join(t.backend.getThread(t.id)!.cwd, "here.png"), png("here"));
  expect(t.shown((await t.call("ask_user", { ...ask, question: "Here?", image: { path: "here.png", alt: "A" } })).itemId)).toEqual({ question: url("here") });
  const before = t.cards();
  const big = t.file("big.png", Buffer.concat([PNG, Buffer.alloc(MAX_PREVIEW_IMAGE)]));
  mkdirSync(join(t.dir, "folder.png"));
  for (const [input, why] of [
    [{ path: join(t.dir, "gone.png") }, /missing or can't be read.*current_thread/], [{ path: big }, /larger than 8 MB/], [{ path: t.file("note.png", Buffer.from("text")) }, /isn't a PNG/],
    [{ path: join(t.dir, "folder.png") }, /isn't a PNG/], [{ path: "https://example.org/a.png" }, /Download/], [{ path: "file://host/a.png" }, /absolute path/], [{ path, source: "tool", number: 1 }, /not both/],
    [{ source: "tool" }, /path, or source with number/], [{}, /path, or source with number/],
  ] as const) expect((await given(input)).error, JSON.stringify(input)).toMatch(why);
  const option = await t.call("ask_user", { ...ask, options: [ask.options[0], { ...ask.options[1], image: { path: join(t.dir, "gone.png"), alt: "A" } }] });
  expect(option.error).toMatch(/^Image for "Green": .*Nothing was changed\.$/);
  expect(t.cards()).toEqual(before);
  expect(pathsFor("~/a.png")[0]).toMatch(/^\/.*\/a\.png$/);
  expect(pathsFor("a\0.png", "/tmp")).toEqual([]);
  // One file whoever follows it, a link or not.
  expect(pathsFor("/a/link/../b%20c.png")).toEqual(["/a/b%20c.png", "/a/b c.png"]);
  // Stopped while it read: nothing shows for a turn that's over.
  for (const [name, input] of [["ask_user", { ...ask, question: "Late?" }], ["share_outcome", result]] as const) {
    const stop = new AbortController();
    vi.spyOn(t.runners[0], "readFile").mockImplementation(async () => (stop.abort(), png("a").toString("base64")));
    const late = await nimisMcp(t.backend, t.id).call(name, { ...input, image: { path, alt: "A" } }, { signal: stop.signal });
    expect(late.isError, name).toBe(true);
  }
  expect(t.store.dashboard.open().some((i) => /Late|Toolbars/.test(JSON.stringify(i)))).toBe(false);
});

it("takes a file only if the agent's session says it may read it, but always what the thread has already", async () => {
  const t = await setup();
  const path = t.file("private.png");
  const link = join(t.dir, "link.png");
  symlinkSync(path, link);
  const give = (given: string, more = {}) => t.call("ask_user", { ...ask, image: { path: given, alt: "A" }, ...more });
  const { itemId } = await give(path);
  const other = await t.start();
  const theirs = (await caller(t, other)("share_outcome", { ...result, image: { path: t.file("theirs"), alt: "Theirs" } })).itemId;
  const kept = (id: string, item: string) => join(t.dir, "images", id, t.store.dashboard.get(item)!.images![0].file);
  const attached = t.file("attached.png", Buffer.concat([png("attached"), Buffer.alloc(6 * 1024 ** 2)]));
  t.backend.sendUserMessage(t.id, "Look", ["small", "large"].map((name) => ({ kind: "upload", name: `${name}.png`, mediaType: "image/png", data: (name === "small" ? png(name) : readFileSync(attached)).toString("base64") })));
  await waitFor(() => t.statusOf(t.id) === "idle", "the turn");
  const before = t.cards();

  const runner = t.runners[0];
  const read = vi.spyOn(runner, "readFile").mockResolvedValue(null);
  // Nimis can read all of these. Who it asks for, and by which name, is what a rule on it goes by.
  for (const no of [path, link, kept(other, theirs)]) {
    expect((await give(no, { itemId })).error, no).toMatch(/can't confirm that you may read this file.*current_thread.*Nothing was changed/);
    expect(read).toHaveBeenLastCalledWith(no, MAX_PREVIEW_IMAGE + 1);
  }
  expect((await give(join(t.dir, "gone.png"), { itemId })).error).toMatch(/missing/);
  read.mockRejectedValue(new Error("The session ended"));
  expect((await give(path, { itemId })).error).toMatch(/gave no answer. Try the same call once more.*open it with your own tools.*Nothing was changed/);
  expect(t.cards()).toEqual(before);

  read.mockClear();
  const { images } = await t.call("current_thread", { images: 9 });
  expect(images.map((i: { name: string }) => i.name).sort()).toEqual(["A", "large.png", "small.png"]);
  for (const image of images) expect(await give(image.path, { itemId }), image.name).toMatchObject({ itemId });
  expect(read).not.toHaveBeenCalled();

  // What the session read is what's used, and its own limit and format checks still hold.
  read.mockResolvedValue(png("as read").toString("base64"));
  await give(path, { itemId });
  expect(t.shown(itemId)).toEqual({ question: url("as read") });
  read.mockResolvedValue(Buffer.from("text").toString("base64"));
  expect((await give(path, { itemId })).error).toMatch(/isn't a PNG/);
  read.mockResolvedValue(Buffer.concat([PNG, Buffer.alloc(MAX_PREVIEW_IMAGE)]).toString("base64"));
  expect((await give(path, { itemId })).error).toMatch(/larger than 8 MB/);
  // Swapped for another while it was read.
  read.mockImplementation(async () => { rmSync(link); symlinkSync(attached, link); return png("private.png").toString("base64"); });
  expect((await give(link, { itemId })).error).toMatch(/changed while/);
  expect(t.shown(itemId)).toEqual({ question: url("as read") });
});

it("gives up on a session that doesn't answer", async () => {
  const t = await setup();
  const path = t.file("a");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    vi.spyOn(t.runners[0], "readFile").mockReturnValue(new Promise(() => {}));
    const asked = expect(t.backend.readAsAgent(t.id, path, 9)).rejects.toThrow("in time");
    await vi.advanceTimersByTimeAsync(15_000);
    await asked;
  } finally {
    vi.useRealTimers();
  }
});

it("keeps, replaces and removes images on an update, each with its own choice", async () => {
  const t = await setup();
  const image = (name: string) => ({ path: t.file(name), alt: name });
  const [blue, green] = ask.options;
  const { itemId } = await t.call("ask_user", { ...ask, image: image("both"), options: [{ ...blue, image: image("blue") }, { ...green, image: image("green") }] });
  const update = (input: object) => t.call("ask_user", { ...ask, itemId, ...input });
  const all = { question: url("both"), Blue: url("blue"), Green: url("green") };
  // Nothing given, in another order, and with the labels in another case.
  expect(await update({ why: "It reads best." })).not.toHaveProperty("warning");
  expect(t.shown(itemId)).toEqual(all);
  await update({ options: [green, { ...blue, label: "BLUE" }] });
  expect(t.shown(itemId)).toEqual({ question: all.question, Green: all.Green, BLUE: all.Blue });
  // Renamed, twice over in case the first answer was lost, and with the two trading labels.
  for (let i = 0; i < 2; i++) await update({ recommended: "Navy", options: [{ ...blue, label: "Navy", renamedFrom: "blue" }, green] });
  expect(t.shown(itemId)).toEqual({ question: all.question, Navy: all.Blue, Green: all.Green });
  const trade = { recommended: "Navy", options: [{ ...blue, label: "Green", renamedFrom: "Navy" }, { ...green, label: "Navy", renamedFrom: "Green" }, { label: "Grey", consequence: "Plain.", renamedFrom: "grey" }] };
  await update({ recommended: "Navy", options: [{ ...blue, label: "Navy" }, green, { label: "Grey", consequence: "Plain." }] });
  for (let i = 0; i < 2; i++) {
    expect(await update(trade)).not.toHaveProperty("warning");
    expect(t.shown(itemId), String(i)).toEqual({ question: all.question, Green: all.Blue, Navy: all.Green });
  }
  // Each taking the next one's label, again twice over.
  const [one, two] = [{ ...blue, label: "Navy", renamedFrom: "Green" }, { ...green, label: "Teal", renamedFrom: "Navy" }];
  for (let i = 0; i < 2; i++) expect(await update({ recommended: "Navy", options: [one, two] })).not.toHaveProperty("warning");
  expect(t.shown(itemId)).toEqual({ question: all.question, Navy: all.Blue, Teal: all.Green });
  // Renamed without saying so, but with its image given again: nothing was lost.
  expect(await update({ recommended: "Navy", options: [{ ...blue, label: "Navy" }, { ...green, label: "Moss", image: image("green") }] })).not.toHaveProperty("warning");
  await update({ recommended: "Navy", options: [{ ...blue, label: "Green", renamedFrom: "Navy" }, { ...green, label: "Navy", renamedFrom: "Moss" }] });
  // One replaced, one removed, and the question's kept.
  await update({ recommended: "Navy", options: [{ ...blue, label: "Green", image: image("new") }, { ...green, label: "Navy", image: null }] });
  expect(t.shown(itemId)).toEqual({ question: all.question, Green: url("new") });
  // A new choice never takes the image of the one it replaces, and the agent hears where that one is.
  const swapped = await update({ options: [blue, { ...green, label: "Red" }] });
  expect(t.shown(itemId)).toEqual({ question: all.question });
  const [, path] = /"Green" \((\/.*\.png)\)/.exec(swapped.warning)!;
  await update({ image: null, options: [blue, { ...green, label: "Red", image: { path, alt: "new" } }] });
  expect(t.shown(itemId)).toEqual({ Red: url("new") });
  for (const [options, why] of [
    [[blue, { ...green, label: "Teal", renamedFrom: "Purple" }], /no choice "Purple".*"Blue", "Red"/],
    [[{ ...blue, renamedFrom: "Red" }, { ...green, renamedFrom: "red" }], /name the same one/],
  ] as const) expect((await update({ options })).error).toMatch(why);
  expect((await t.call("ask_user", { ...ask, question: "New?", options: [{ ...blue, renamedFrom: "Red" }, green] })).error).toMatch(/goes with the itemId/);

  // A new choice under the label another one had gets none of its image.
  const other = await t.call("ask_user", { ...ask, question: "Which blue?", options: [{ ...blue, image: image("blue") }, green] });
  const added = { ...ask, itemId: other.itemId, question: "Which blue?", options: [{ ...blue, label: "Navy", renamedFrom: "Blue" }, { label: "Blue", consequence: "New." }, green] };
  for (let i = 0; i < 2; i++) await t.call("ask_user", added);
  expect(t.shown(other.itemId)).toEqual({ Navy: all.Blue });

  const shared = await t.call("share_outcome", { ...result, image: image("both") });
  expect(await t.call("share_outcome", { ...result, text: "Again." })).toEqual(shared);
  expect(t.shown(shared.itemId)).toEqual({ question: url("both") });
  expect(await t.call("share_outcome", { ...result, image: null })).toEqual({ itemId: shared.itemId, image: "none" });
  expect(t.store.dashboard.get(shared.itemId)!.images).toBeUndefined();
  // One the user closed is a new item when it's shared again, with the same image. One the agent withdrew starts afresh.
  let last = await t.call("share_outcome", { ...result, image: image("both") });
  t.backend.dashboard.dismiss(last.itemId);
  const again = await t.call("share_outcome", { ...result, text: "Again." });
  expect(again).toEqual({ itemId: expect.not.stringContaining(last.itemId), image: "saved" });
  expect(t.shown(again.itemId)).toEqual({ question: url("both") });
  t.backend.dashboard.dismiss(again.itemId);
  last = await t.call("share_outcome", { ...result, image: null });
  expect(last.image).toBe("none");
  t.backend.dashboard.dismiss(last.itemId);
  last = await t.call("share_outcome", { ...result, image: image("both") });
  t.backend.dashboard.dismiss(last.itemId);
  last = await t.call("share_outcome", result);
  expect(last.image).toBe("saved");
  await t.call("close_item", { itemId: last.itemId, as: "withdrawn", note: "Wrong" });
  expect((await t.call("share_outcome", result)).image).toBe("none");
});

it("goes by how things stand once files are read", async () => {
  const t = await setup();
  const image = { path: t.file("a"), alt: "A" };
  const { itemId } = await t.call("ask_user", { ...ask, image });
  const read = t.backend.questionImages.pick.bind(t.backend.questionImages);
  // Answered here while an update reads its files.
  const pick = vi.spyOn(t.backend.questionImages, "pick").mockImplementationOnce(async (...args) => {
    const picked = await read(...args);
    t.store.dashboard.answer(itemId, 1, { kind: "ask-back", choice: null, note: "How wide?", device: null, client: null }, Date.now());
    return picked;
  });
  const before = t.store.dashboard.get(itemId)!.body;
  expect((await t.call("ask_user", { ...ask, itemId, why: "Changed.", image: { path: t.file("b"), alt: "B" } })).error).toMatch(/just answered this/);
  pick.mockRestore();
  expect(t.store.dashboard.get(itemId)!.body).toEqual(before);
  expect(t.shown(itemId)).toEqual({ question: url("a") });
  // A number is looked up before any file is read, in which the turn could end.
  const order: string[] = [];
  vi.spyOn(t.backend, "numberedImage").mockImplementation(() => { order.push("number"); throw new Error("none"); });
  const reading = t.backend.questionImages.pick(t.id, [image, { source: "tool", number: 1, alt: "B" }]).then(() => order.push("read"));
  expect(order).toEqual(["number"]);
  await reading;
  // A later update with no files to read doesn't overtake one that has them.
  const made = await t.call("share_outcome", { ...result, image });
  await Promise.all([t.call("share_outcome", { ...result, text: "First.", image: { path: t.file("slow.png", Buffer.concat([PNG, Buffer.alloc(4 * 1024 ** 2)])), alt: "A" } }), t.call("share_outcome", { ...result, text: "Second." })]);
  expect(t.store.dashboard.get(made.itemId)!.body).toMatchObject({ text: "Second." });
  expect((await t.call("share_outcome", { ...result, image: { ...image, alt: "See ghp_abcdefghij0123456789" } })).error).toMatch(/secret|token|password|credential/i);
});

it("keeps a question's image through an update after its file is lost, and says so", async () => {
  const t = await setup();
  const { itemId } = await t.call("ask_user", { ...ask, image: { path: t.file("a"), alt: "A" } });
  rmSync(join(t.dir, "images", t.id), { recursive: true });
  expect((await t.call("ask_user", { ...ask, itemId, why: "It reads best." })).images).toEqual({ question: "unavailable", options: ["none", "none"] });
  // Asking the same again, or updating it, saves it anew.
  const again = { ...ask, image: { path: join(t.dir, "a"), alt: "A" } };
  expect(await t.call("ask_user", again)).toMatchObject({ itemId, images: { question: "saved" } });
  rmSync(join(t.dir, "images", t.id), { recursive: true });
  expect((await t.call("ask_user", { ...again, itemId })).images.question).toBe("saved");
  // A result says the same of its own.
  await t.call("share_outcome", { ...result, image: again.image });
  rmSync(join(t.dir, "images", t.id), { recursive: true });
  expect((await t.call("share_outcome", { ...result, text: "Blue." })).image).toBe("unavailable");
  expect((await t.call("list_dashboard", {})).items.find((i: { title?: string }) => i.title === result.title).image).toBe("unavailable");
});

it("lists a thread's earlier images to use again, leaving out those that are gone", async () => {
  const t = await setup();
  const upload = (name: string) => ({ kind: "upload", name, mediaType: "image/png", data: png(name).toString("base64") } as const);
  t.backend.sendUserMessage(t.id, "Compare", [upload("first.png")]);
  await waitFor(() => t.statusOf(t.id) === "idle", "the first turn");
  const release = holdNextTurn(t.runners[0]);
  t.backend.sendUserMessage(t.id, "And this");
  feedSdk(t.backend, t.id, { type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "tool_use", id: "read", name: "Read", input: { file_path: "/tmp/chart.png" } }] } });
  feedSdk(t.backend, t.id, toolResult(png("chart"), "read"));
  feedSdk(t.backend, t.id, toolResult(png("helper"), "other", "helper"));
  release();
  await waitFor(() => t.statusOf(t.id) === "idle", "the second turn");
  // From before images were kept in files, and one whose file and data are both gone.
  t.store.appendEvent(t.id, { kind: "tool-results", results: [{ toolId: "old", text: "", isError: false, images: [{ mediaType: "image/png", data: png("old").toString("base64") }] }] });
  t.store.appendEvent(t.id, { kind: "tool-results", results: [{ toolId: "lost", text: "", isError: false, images: [{ mediaType: "image/png" }, { mediaType: "image/png", file: `${"0".repeat(64)}.png` }] }] });
  // Codex records only the path it looked at.
  const viewed = t.file("viewed.png");
  t.store.appendEvent(t.id, { kind: "reply", blocks: [{ type: "tool", id: "view", name: "Read", input: { file_path: viewed } }, { type: "tool", id: "view2", name: "Read", input: { file_path: join(t.dir, "deleted.png") } }] });
  t.store.appendEvent(t.id, { kind: "tool-results", results: ["view", "view2"].map((toolId) => ({ toolId, text: "Viewed the image.", isError: false })) });
  // One it couldn't open, and one it read as text.
  t.store.appendEvent(t.id, { kind: "reply", blocks: ["failed", "text"].map((id) => ({ type: "tool", id, name: "Read", input: { file_path: viewed } })) });
  t.store.appendEvent(t.id, { kind: "tool-results", results: [{ toolId: "failed", text: "Viewed the image.", isError: true }, { toolId: "text", text: "1 note", isError: false }] });

  // A conversation brought in from elsewhere.
  const imported = new ImageFiles(join(t.dir, "images")).save(t.id, "image/png", png("imported").toString("base64"))!;
  t.store.appendEvent(t.id, { kind: "imported", message: { kind: "tool-results", results: [{ toolId: "imported", text: "", isError: false, images: [{ mediaType: "image/png", file: imported }] }] } });

  const { images, missing } = await t.call("current_thread", { images: 20 });
  expect(images.map((i: { name: string; from: string }) => `${i.from}: ${i.name}`)).toEqual(["tool: Tool result", "tool: viewed.png", "tool: Tool result", "tool: Tool result", "tool: chart.png", "attachment: first.png"]);
  expect(missing).toBe(3);
  // Several from one result are newest first too, and one too big to show doesn't count.
  const shots = ["one", "two"].map((name) => ({ mediaType: "image/png", data: png(name).toString("base64") }));
  t.store.appendEvent(t.id, { kind: "tool-results", results: [{ toolId: "shots", text: "", isError: false, images: [...shots, { mediaType: "image/png", data: Buffer.concat([PNG, Buffer.alloc(MAX_PREVIEW_IMAGE)]).toString("base64") }] }] });
  const latest = await t.call("current_thread", { images: 2 });
  expect(latest.images.map((i: { path: string }) => readFileSync(i.path).subarray(PNG.length).toString())).toEqual(["two", "one"]);
  expect(latest.missing).toBe(1);
  expect((await t.call("current_thread", { images: 1 })).images).toHaveLength(1);
  expect(await t.call("current_thread", {})).not.toHaveProperty("images");
  // Nimis has no copy of the one Codex looked at, so it's checked again.
  const refused = vi.spyOn(t.runners[0], "readFile").mockResolvedValue(null);
  expect((await t.call("ask_user", { ...ask, image: { path: viewed, alt: "Viewed" } })).error).toMatch(/can't confirm/);
  refused.mockRestore();
  const chart = images.find((i: { name: string }) => i.name === "chart.png");
  const { itemId } = await t.call("ask_user", { ...ask, image: { path: chart.path, alt: "The chart" } });
  expect(t.shown(itemId)).toEqual({ question: url("chart") });
  // Once on the dashboard it's still one image.
  await t.call("close_item", { itemId, as: "withdrawn", note: "Not needed" });
  const after = (await t.call("current_thread", { images: 20 })).images;
  expect(after).toHaveLength(8);
  expect(after[0]).toMatchObject({ name: "The chart", from: "dashboard" });
});

it("lets a fork use the images of the conversation it continues, and outlive its source", { timeout: 60_000 }, async () => {
  const t = await setup();
  // Too big to go inline, so it's kept as a file.
  const large = Buffer.concat([png("large"), Buffer.alloc(6 * 1024 ** 2)]);
  const parent = await t.start({ workspace: "worktree", attachments: [["first.png", png("first")], ["large.png", large]].map(([name, data]) => ({ kind: "upload" as const, name: name as string, mediaType: "image/png", data: (data as Buffer).toString("base64") })) });
  await waitFor(() => forkPoints(t.backend.getEvents(parent)).every((p) => t.store.turnCommit(parent, p.resultSeq) !== null), "the turn's commit");
  const shown = await caller(t, parent)("share_outcome", { ...result, image: { path: t.file("shown"), alt: "Shown" } });
  await waitFor(() => Date.now() > t.store.dashboard.get(shown.itemId)!.updatedAt, "a later time");
  t.store.appendEvent(parent, { kind: "tool-results", results: [{ toolId: "early", text: "", isError: false, images: [{ mediaType: "image/png", data: png("early").toString("base64") }] }] });
  t.backend.sendUserMessage(parent, "again");
  await waitFor(() => forkPoints(t.backend.getEvents(parent)).length === 2 && t.statusOf(parent) === "idle", "another turn");
  await waitFor(() => forkPoints(t.backend.getEvents(parent)).every((p) => t.store.turnCommit(parent, p.resultSeq) !== null), "its commit");
  const { seq } = forkPoints(t.backend.getEvents(parent)).at(-1)!;
  t.store.appendEvent(parent, { kind: "tool-results", results: [{ toolId: "later", text: "", isError: false, images: [{ mediaType: "image/png", data: png("later").toString("base64") }] }] });
  const fork = await t.start({ workspace: "worktree", fork: { threadId: parent, seq } });
  const call = caller(t, fork);
  // Nothing from after the fork.
  await caller(t, parent)("share_outcome", { ...result, title: "Later", image: { path: t.file("after"), alt: "After" } });
  const { images, note } = await call("current_thread", { images: 20 });
  expect(images).toMatchObject([{ name: "Tool result", from: "tool" }, { name: "Shown", from: "dashboard" }, { name: "large.png", from: "attachment" }, { name: "first.png", from: "attachment" }]);
  expect(note).toBeUndefined();
  expect(shown.image).toBe("saved");
  // Its own session can't read its source's copies, as in Auto, but it had those images too. Not what came after.
  const own = vi.spyOn(t.runners.at(-1)!, "readFile").mockResolvedValue(null);
  const { itemId } = await call("ask_user", { ...ask, image: { path: images[3].path, alt: "First" } });
  const [later] = (await caller(t, parent)("current_thread", { images: 1 })).images;
  expect(later.name).toBe("After");
  expect((await call("share_outcome", { ...result, image: { path: later.path, alt: "After" } })).error).toMatch(/can't confirm/);
  expect(own).toHaveBeenCalledOnce();
  await t.backend.deleteThread(parent, true);
  expect(t.shown(itemId)).toEqual({ question: url("first") });
  expect(await call("current_thread", { images: 20 })).toMatchObject({ images: [{ name: "First", from: "dashboard" }, { name: "large.png", from: "attachment" }], note: expect.stringContaining("was deleted") });
});

it("keeps a question's images when its assistant is reset", async () => {
  const t = await setup();
  const assistant = await t.backend.createAssistant({ permissionMode: "auto" });
  t.backend.sendUserMessage(assistant.id, "hello");
  await waitFor(() => t.statusOf(assistant.id) === "idle" && t.runners.length === 2, "its turn");
  const { itemId } = await caller(t, assistant.id)("ask_user", { ...ask, image: { path: t.file("a"), alt: "A" } });
  const [{ file }] = t.store.dashboard.get(itemId)!.images!;
  const files = new ImageFiles(join(t.dir, "images"));
  files.saveOrigin(assistant.id, file, ["other"]);
  const closed = (await caller(t, assistant.id)("share_outcome", { ...result, image: { path: t.file("b"), alt: "B" } })).itemId;
  t.backend.dashboard.dismiss(closed, t.store.dashboard.get(closed)!.revision);
  await t.backend.manageAssistant(assistant.id, "disable");
  await t.backend.manageAssistant(assistant.id, "reset");
  const next = t.store.getAssistantThread()!.id;
  expect(t.store.dashboard.get(itemId)!.threadId).toBe(next);
  expect(files.origin(next, file)).toEqual(["other"]);
  expect(t.shown(itemId)).toEqual({ question: url("a") });
  // One that's over too.
  expect(t.shown(closed)).toEqual({ question: url("b") });
});

it("keeps a question's images when another thread has it from then on, noting whose they were", async () => {
  const t = await setup();
  const { itemId } = await t.call("ask_user", { ...ask, image: { path: t.file("a"), alt: "A" } });
  const [{ file }] = t.store.dashboard.get(itemId)!.images!;
  const lead = await t.start();
  const answer = { answerId: "a", itemId, question: ask.question, choice: "Blue", note: "", kind: "first" } as never;
  // The thread that asked can't take the answer, so it reaches the one coordinating it.
  t.backend.dashboard.delivered([answer], "message", lead);
  expect(t.store.dashboard.get(itemId)!.threadId).toBe(lead);
  expect(t.shown(itemId)).toEqual({ question: url("a") });
  expect(new ImageFiles(join(t.dir, "images")).origin(lead, file)).toEqual([t.id]);
});

it("keeps the note of whose an image was when a call that would clear it fails", async () => {
  const t = await setup();
  const other = await t.start({ projectId: NO_PROJECT });
  const theirs = join(t.backend.getThread(other)!.cwd, "plan.png");
  writeFileSync(theirs, png("plan"));
  const { itemId } = await t.call("ask_user", { ...ask, image: { path: theirs, alt: "Plan" } });
  const files = new ImageFiles(join(t.dir, "images"));
  const from = () => files.origin(t.id, t.store.dashboard.get(itemId)!.images![0].file);
  expect(from()).toEqual([other]);
  const change = { ...ask, itemId, image: { path: t.file("plan"), alt: "Plan" }, options: [{ ...ask.options[0], image: { path: t.file("blue"), alt: "Blue" } }, ask.options[1]] };
  const original = ImageFiles.prototype.save;
  const save = vi.spyOn(ImageFiles.prototype, "save").mockImplementationOnce(function (this: ImageFiles, ...args) { return original.apply(this, args); }).mockReturnValueOnce(null);
  expect((await t.call("ask_user", change)).error).toMatch(/Could not save/);
  save.mockRestore();
  expect(from()).toEqual([other]);
  expect(t.shown(itemId)).toEqual({ question: url("plan") });
  await t.call("ask_user", change);
  expect(from()).toEqual([]);
});

it("shows linked computers a question's images, except one from a hidden thread's files", async () => {
  const { b, x } = await linkedPair();
  const handlers = createHandlers(b.backend, {} as never);
  await b.backend.updateSettings({ questionModes: { agents: "decide", own: "dashboard" } });
  const start = async (extra = {}) => {
    const { id } = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "hello", ...extra });
    await waitFor(() => b.statusOf(id) === "idle", "idle");
    return id;
  };
  const [id, other] = [await start(), await start({ projectId: NO_PROJECT })];
  const secret = join(b.backend.getThread(other)!.cwd, "plan.png");
  const open = join(b.repo, "open.png");
  writeFileSync(secret, png("secret"));
  writeFileSync(open, png("open"));
  const { itemId } = await caller(b, id)("ask_user", { ...ask, image: { path: open, alt: "Open" }, options: [{ ...ask.options[0], image: { path: secret, alt: "Plan" } }, ask.options[1]] });
  const linked = async (item = itemId) => {
    await x.poll();
    return x.state().directory!.dashboard!.snapshot.items.find((i) => i.id === item)!.images!;
  };
  const images = await linked();
  expect(images.map((i) => i.alt)).toEqual(["Open", "Plan"]);
  const { device, trustId, directory } = x.state();
  // By its file name, as a computer that saw it earlier still knows it.
  const opened = async (file: string, from = id) =>
    (await x.ui({ op: "thread", device: device!, trustId: trustId!, grant: x.state().directory!.grant, request: { kind: "fetch", id: from, call: "toolImage", args: [file] } })).value;
  expect(directory!.grant).toBeTruthy();
  const [openFile, secretFile] = images.map((i) => i.file);
  expect(await opened(secretFile)).toBe(url("secret"));
  b.store.updateThread(other, { hideFromComputers: true });
  const withheld = (option: string | null) => ({ file: "not-shared", alt: "It isn't shared with linked computers.", option });
  expect(await linked()).toEqual([images[0], withheld("Blue")]);
  await expect(opened(secretFile)).rejects.toThrow("isn't shared with linked computers");
  expect(await opened(openFile)).toBe(url("open"));
  // Here, and on paired phones, which make the same call, it's all still there.
  expect(handlers.toolImage(id, secretFile)).toBe(url("secret"));
  expect(b.backend.getDashboard().items.find((i) => i.id === itemId)!.images).toHaveLength(2);

  // An update that keeps it, and using Nimis's copy again, in any thread, don't make it anyone else's.
  const call = caller(b, id);
  const [blue, green] = ask.options;
  await call("ask_user", { ...ask, itemId, why: "It reads best." });
  expect(await linked()).toEqual([images[0], withheld("Blue")]);
  const { warning } = await call("ask_user", { ...ask, itemId, recommended: "Navy", options: [{ ...blue, label: "Navy" }, green] });
  const [, copy] = /\((\/.*\.png)\)/.exec(warning)!;
  await call("ask_user", { ...ask, itemId, recommended: "Navy", options: [{ ...blue, label: "Navy", image: { path: copy, alt: "Plan" } }, green] });
  expect(await linked()).toEqual([images[0], withheld("Navy")]);
  const listed = (await call("current_thread", { images: 9 })).images.find((i: { name: string }) => i.name === "Plan").path;
  // Such a listing is among what linked computers don't get while a thread is hidden.
  expect(quotesDashboard(JSON.stringify(await call("current_thread", { images: 9 })))).toBe(true);
  const link = join(b.dir, "link.png");
  symlinkSync(secret, link);
  for (const [n, from, path] of [[1, id, listed], [2, await start(), copy], [3, id, link]] as const) {
    const shared = await caller(b, from)("share_outcome", { ...result, title: `Result ${n}`, image: { path, alt: "Plan" } });
    expect(await linked(shared.itemId), String(n)).toEqual([withheld(null)]);
    await expect(opened(secretFile, from), String(n)).rejects.toThrow("isn't shared with linked computers");
    // Nor once it's over.
    b.backend.dashboard.dismiss(shared.itemId, b.store.dashboard.get(shared.itemId)!.revision);
    await x.poll();
    expect(x.state().directory!.dashboard!.snapshot.closed.find((i) => i.id === shared.itemId)?.images, String(n)).toEqual([withheld(null)]);
  }
  // Nor one from a worktree no thread has any more, which can have been a hidden one's.
  const left = join(b.backend.getSettings().worktreesDir, "gone");
  mkdirSync(left, { recursive: true });
  writeFileSync(join(left, "left.png"), png("left"));
  const unowned = await call("share_outcome", { ...result, title: "Left", image: { path: join(left, "left.png"), alt: "Left" } });
  expect(await linked(unowned.itemId)).toEqual([withheld(null)]);
  await expect(opened(b.store.dashboard.get(unowned.itemId)!.images![0].file)).rejects.toThrow("isn't shared with linked computers");
  // Until that thread is shown again.
  b.store.updateThread(other, { hideFromComputers: false });
  await x.poll();
  expect(await opened(secretFile)).toBe(url("secret"));
  b.store.updateThread(other, { hideFromComputers: true });
  await x.poll();
  await expect(opened(secretFile)).rejects.toThrow("isn't shared with linked computers");
  // Nor does writing the copy in a reply, or counting it among what a tool returned.
  const preview = (path: string) => x.ui({ op: "thread", device: device!, trustId: trustId!, grant: x.state().directory!.grant, request: { kind: "fetch", id, call: "previewLocalImage", args: [path] } });
  // A Mac has another path to every file.
  const otherwise = process.platform === "darwin" ? ["/System/Volumes/Data" + realpathSync.native(copy)] : [];
  for (const path of otherwise) {
    const shared = await call("share_outcome", { ...result, title: "Otherwise", image: { path, alt: "Plan" } });
    expect(await linked(shared.itemId)).toEqual([withheld(null)]);
  }
  // The note beside the copy says whose it is. By its number on the disk, a Mac opens a file without saying where it is.
  expect(fileOwners(b.backend, b.store, copy + ".from", id)).toContain(other);
  if (process.platform === "darwin") {
    const { dev, ino } = statSync(copy);
    expect(fileOwners(b.backend, b.store, `/.vol/${dev}/${ino}`, id)).toEqual([UNKNOWN_OWNER]);
  }
  for (const path of [secret, copy, ...otherwise]) await expect(preview(path), path).rejects.toThrow("isn't shared with linked computers");
  expect(await preview(open)).toMatchObject({ value: url("open") });
  vi.spyOn(b.backend, "numberedImage").mockReturnValue({ file: basename(copy), data: { mediaType: "image/png", data: png("secret").toString("base64") } } as never);
  const numbered = await call("share_outcome", { ...result, title: "Numbered", image: { source: "tool", number: 1, alt: "Plan" } });
  expect(await linked(numbered.itemId)).toEqual([withheld(null)]);
  // One the thread has from a file of its own isn't anyone else's.
  writeFileSync(secret, png("open"));
  const own = await call("share_outcome", { ...result, title: "Own", image: { path: secret, alt: "Plan" } });
  expect((await linked(own.itemId)).map((i) => i.alt)).toEqual(["Plan"]);
  // Nor is one its conversation showed before it was on the dashboard, or one the user attaches after.
  const seen = b.backend["images"]!.save(id, "image/png", png("seen").toString("base64"))!;
  writeFileSync(secret, png("seen"));
  await call("share_outcome", { ...result, title: "Seen", image: { path: secret, alt: "Plan" } });
  expect(await opened(seen)).toBe(url("seen"));
  b.backend.sendUserMessage(id, "This one", [{ kind: "upload", name: "plan.png", mediaType: "image/png", data: png("secret").toString("base64") }]);
  await waitFor(() => b.statusOf(id) === "idle", "the message");
  expect(await opened(secretFile)).toBe(url("secret"));
});

it("still shows linked computers a fork's own copies of what was attached before it, while its source is hidden", { timeout: 60_000 }, async () => {
  const { b, x } = await linkedPair();
  createHandlers(b.backend, {} as never);
  await b.backend.updateSettings({ questionModes: { agents: "decide", own: "dashboard" } });
  const start = async (extra = {}) => {
    const { id } = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "hello", ...extra });
    await waitFor(() => b.statusOf(id) === "idle", "idle");
    return id;
  };
  // Too big to go inline, so it's kept as a file.
  const large = Buffer.concat([png("large"), Buffer.alloc(6 * 1024 ** 2)]);
  const source = await start({ attachments: [{ kind: "upload", name: "large.png", mediaType: "image/png", data: large.toString("base64") }] });
  const fork = await start({ fork: { threadId: source, seq: forkPoints(b.backend.getEvents(source)).at(-1)!.seq } });
  b.store.updateThread(source, { hideFromComputers: true });
  const attached = async (id: string): Promise<string> => (await caller(b, id)("current_thread", { images: 9 })).images.find((i: { from: string }) => i.from === "attachment").path;
  const theirs = await attached(source);
  const [copy] = b.store.getThread(fork)!.forkedFrom!.files!.map((path) => b.backend["images"]!.attachedFile(fork, path)!);
  expect(copy).toContain(fork);
  await x.poll();
  const { device, trustId, directory } = x.state();
  const preview = (path: string) => x.ui({ op: "thread", device: device!, trustId: trustId!, grant: directory!.grant, request: { kind: "fetch", id: fork, call: "previewLocalImage", args: [path] } });
  expect(await preview(copy)).toMatchObject({ value: `data:image/png;base64,${large.toString("base64")}` });
  await expect(preview(theirs)).rejects.toThrow("isn't shared with linked computers");
  const { itemId } = await caller(b, fork)("share_outcome", { ...result, image: { path: copy, alt: "Large" } });
  await x.poll();
  expect(x.state().directory!.dashboard!.snapshot.items.find((i) => i.id === itemId)!.images).toMatchObject([{ alt: "Large" }]);
});

it("treats an unknown owner, or a note that can't be read, as a hidden thread's while there is one", async () => {
  const { b } = await linkedPair();
  const { id } = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "hello" });
  await waitFor(() => b.statusOf(id) === "idle", "idle");
  const image = { file: `${"a".repeat(64)}.png`, alt: "A", option: null };
  mkdirSync(join(b.dir, "images", id), { recursive: true });
  writeFileSync(join(b.dir, "images", id, `${image.file}.from`), "[");
  const view = () => [b.backend.desktopView.hidesOwner(UNKNOWN_OWNER), b.backend.questionImages.withheld(id, image.file)];
  expect(view()).toEqual([false, false]);
  b.store.updateThread(id, { hideFromComputers: true });
  expect(view()).toEqual([true, true]);
});
