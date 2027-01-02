import { beforeEach, expect, it, vi } from "vitest";
import type { DesktopAction, DesktopConversation, DesktopRequest, DesktopResponse, DesktopState } from "@shared/desktop";
import { PAIRED_CALLS, PAIRED_CALLS_FEATURE, PAIRED_CHUNK_BYTES, pairedRule } from "@shared/pairedCalls";
import type { BackendEvent, NimisApi, StoredEvent, Thread } from "@shared/types";
import { DraftStore, threadDraftKey } from "./drafts";
import { type PendingFile, pendingUploads, sendWithUploads, uploadsFor } from "./attachmentFiles";
import { controlBuildThere, fetchThere, machineOf, pairedSession, setPairedPeers, startKey, takesCalls, unsure, withPairedThreads } from "./pairedApi";
import { ownId, pairedId, pairedPart, pairedRef, pairedThread } from "./pairedId";
import { restoredWindow, windowAfterGrowth } from "./timelineWindow";
import { timelineSync } from "./mergeEvents";

const ID = pairedId("trust", "t1");
const peer = { trustId: "trust", device: "studio-device", name: "Studio", online: true, features: [PAIRED_CALLS_FEATURE], directory: { grant: "g", control: true, projects: [], threads: [{ id: "t1" }], tasks: {} } } as unknown as DesktopState;
const stored = (seq: number): StoredEvent => ({ seq, threadId: "t1", at: seq, event: { kind: "user", text: `m${seq}` } } as StoredEvent);
const conversation = (patch: Partial<DesktopConversation> = {}) => ({
  thread: { id: "t1", status: "idle", links: [{ id: "l", threadId: "t1" }] }, approvals: [], partial: null, tasks: [], turns: [], more: false, delivery: "send", revision: "r",
  queue: { threadId: "t1", paused: null, items: [{ id: "q1", threadId: "t1", text: "later" }] },
  page: { platform: "linux", compacting: false, tasks: null, totals: null, sideChat: null, browser: null, settings: {}, usage: {} }, ...patch,
}) as unknown as DesktopConversation;

let answer: (request: DesktopRequest) => DesktopResponse | Promise<DesktopResponse>;
let asked: DesktopRequest[];
let here: Record<string, ReturnType<typeof vi.fn>>;
let api: NimisApi;
beforeEach(() => {
  asked = [];
  answer = (request) => request.kind === "read" ? { conversation: conversation(), events: [stored(1), stored(2)].filter((e) => e.seq > request.after) }
    : request.kind === "call" ? { outcome: { state: "done", value: request.call === "startUpload" ? "up1" : undefined } } : { value: "there" };
  here = Object.fromEntries([...Object.keys(PAIRED_CALLS), "onEvent"].map((name) => [name, vi.fn(async () => ({ on: "this computer" }))]));
  here.onEvent = vi.fn(() => () => {});
  here.desktop = vi.fn(async (action: DesktopAction) => {
    expect(action).toMatchObject({ op: "thread", trustId: "trust", device: "studio-device", grant: "g" });
    const { request } = action as Extract<DesktopAction, { op: "thread" }>;
    asked.push(request);
    return answer(request);
  });
  setPairedPeers([]);
  api = withPairedThreads(here as unknown as NimisApi);
  vi.stubGlobal("window", { nimis: api });
  setPairedPeers([peer]);
});
/** What reached this computer's own backend, other than what was passed on. */
const ran = () => Object.entries(here).filter(([name, fn]) => name !== "desktop" && name !== "onEvent" && fn.mock.calls.length).map(([name]) => name);

it("never carries out a call about a linked thread on this computer", async () => {
  // These name no thread: they list every one, here and there.
  const lists = new Set(["onEvent", "liveTasks", "changeTotals"]);
  const call = api as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  for (const name of Object.keys(PAIRED_CALLS)) {
    const { access, where } = pairedRule(name);
    if (access === "here" || lists.has(name)) continue;
    await call[name]!(...(where === "last" ? [1, ID] : where === "input" ? [{ projectId: ID, prompt: "x" }] : [ID, 0, ""])).catch(() => {});
    // One that isn't meant for a linked thread is refused wherever that's named.
    if (access === false) for (const args of [["x", ID], [{ threadId: ID }], ["x", { projectId: ID }]]) await expect(call[name]!(...args), name).rejects.toThrow(/can only be done on Studio/);
  }
  expect(ran()).toEqual([]);
  // Except that it closes this computer's own notification about the thread, which only knows it by this id.
  await api.markThreadSeen(ID);
  expect(ran()).toEqual(["markThreadSeen"]);
  expect(here.markThreadSeen!.mock.calls).toEqual([[ID]]);
});

it("leaves calls about this computer's threads alone, whatever the user wrote in them", async () => {
  await api.sendMessage("local", ID);
  await api.renameThread("local", ID);
  await api.createThread({ projectId: "p", prompt: ID });
  await api.startUpload(5, "local");
  expect(here.sendMessage).toHaveBeenCalledWith("local", ID);
  expect(here.createThread).toHaveBeenCalledWith({ projectId: "p", prompt: ID });
  expect(here.startUpload).toHaveBeenCalledWith(5, "local");
  expect(asked).toEqual([]);
});

it("sends each kind of call with the ids its computer knows", async () => {
  await api.renameThread(ID, "New");
  await api.reviewList(ID, "s");
  await api.removeQueuedMessage(pairedPart(ID, "q1"));
  await api.reorderQueue(ID, [pairedPart(ID, "q2"), pairedPart(ID, "q1")]);
  await api.previewLocalFile("file:///a.md", ID);
  await api.getStorage({ threadId: ID });
  const op = expect.any(String);
  expect(asked).toEqual([
    { kind: "call", id: "t1", operation: op, call: "renameThread", args: ["New"] },
    { kind: "fetch", id: "t1", call: "reviewList", args: ["s"] },
    { kind: "call", id: "t1", operation: op, call: "removeQueuedMessage", args: ["q1"] },
    { kind: "call", id: "t1", operation: op, call: "reorderQueue", args: [["q2", "q1"]] },
    { kind: "fetch", id: "t1", call: "previewLocalFile", args: ["file:///a.md"] },
    { kind: "fetch", id: "t1", call: "getStorage", args: [] },
  ]);
  await expect(api.reorderQueue(ID, ["q1"])).rejects.toThrow("That isn't part of this thread.");
  await expect(api.reorderQueue(ID, [pairedPart(pairedId("trust", "t2"), "q1")])).rejects.toThrow("That isn't part of this thread.");
});

it("passes on whether a message was meant for the turn, for later or neither", async () => {
  for (const later of [false, true, undefined]) await api.sendMessage(ID, "hi", [], false, [], later);
  expect(asked.map((r) => (r as { args: unknown[] }).args)).toEqual([["hi", [], false, [], false], ["hi", [], false, [], true], ["hi", [], false, []]]);
});

it("copies files ahead in pieces the other computer can take, and drops them when sending fails", async () => {
  const data = Buffer.alloc(PAIRED_CHUNK_BYTES * 2 + 5, 7);
  const file = (data: Uint8Array, name: string) => ({ blob: new Blob([data as never]), name, mediaType: "" });
  const uploads = uploadsFor(ID);
  const sent: number[] = [];
  const send = (files: PendingFile[]) => sendWithUploads(uploads, () => pendingUploads(files, { api: uploads, onProgress: (p) => sent.push(p.sent) }), (ready) => api.sendMessage(ID, "look", ready));
  await send([file(data, "big.bin")]);
  expect(sent.at(-1)).toBe(data.length);
  const pieces = asked.flatMap((r) => (r.kind === "call" && r.call === "uploadChunk" ? [r.args as [string, number, string]] : []));
  expect(pieces.map(([id, at]) => [id, at])).toEqual([["up1", 0], ["up1", PAIRED_CHUNK_BYTES], ["up1", PAIRED_CHUNK_BYTES * 2]]);
  expect(Buffer.concat(pieces.map((p) => Buffer.from(p[2], "base64"))).equals(data)).toBe(true);
  expect(asked.at(-1)).toMatchObject({ call: "sendMessage", args: ["look", [{ kind: "staged", name: "big.bin", upload: "up1", size: data.length }]] });

  const before = answer;
  answer = (request) => {
    if (request.kind === "call" && request.call === "sendMessage") throw new Error("Refused.");
    return before(request);
  };
  await expect(send([file(Buffer.from("abc"), "a")])).rejects.toThrow("Refused.");
  await vi.waitFor(() => expect(asked.at(-1)).toMatchObject({ call: "cancelUpload", args: ["up1"] }));
  // It says that nothing was sent, not that something may have been.
  answer = (request) => request.kind === "call" && request.call === "uploadChunk" ? { unconfirmed: true } : before(request);
  await expect(send([file(Buffer.from("abc"), "a")])).rejects.toThrow("The files couldn’t be copied to Studio, so nothing was sent. Contact with Studio was lost.");
  expect(unsure.get(ID)).toBeNull();
  answer = before;
  await expect(api.sendMessage(ID, "look", [{ kind: "upload", name: "a", mediaType: "", data: "AAAA" }])).rejects.toThrow(/Attach this file again/);
});

it("says whose Settings a refusal is about", async () => {
  const refuse = (text: string) => { answer = () => { throw new Error(text); }; return api.renameThread(ID, "x"); };
  await expect(refuse("Error invoking remote method 'nimis:desktop': Error: Set the terminal command in Settings first.")).rejects.toThrow(/^On Studio: Set the terminal command in Settings first\.$/);
  await expect(refuse("Can't find this file on the computer running Nimis.")).rejects.toThrow(/^On Studio: Can't/);
  // One that says so already, or that isn't about them, stays.
  await expect(refuse("Turn it on in Settings on Studio.")).rejects.toThrow(/^Turn it on/);
  await expect(refuse("Refused.")).rejects.toThrow(/^Refused\.$/);
});

it("sends what's too long for a request ahead in pieces, as a whole file marked viewed is", async () => {
  const events: BackendEvent[] = [];
  api.onEvent((e) => events.push(e));
  const text = "é".repeat(PAIRED_CHUNK_BYTES);
  await api.setViewed(ID, "k", text);
  const pieces = asked.flatMap((r) => (r.kind === "call" && r.call === "uploadChunk" ? [Buffer.from((r.args as string[])[2]!, "base64")] : []));
  expect(JSON.parse(Buffer.concat(pieces).toString())).toEqual(["k", text]);
  expect(asked.at(-1)).toMatchObject({ call: "setViewed", args: [], upload: "up1" });
  expect(events).toEqual([{ type: "viewed-changed", threadId: ID, key: "k", marked: true }]);
});

it("lets a linked thread go here once it's deleted there, but not when that failed", async () => {
  const events: BackendEvent[] = [];
  api.onEvent((e) => events.push(e));
  answer = () => { throw new Error("Refused."); };
  await expect(api.deleteThread(ID, false)).rejects.toThrow("Refused.");
  expect(events).toEqual([]);
  answer = () => ({ outcome: { state: "done", value: { keptBranch: null } } });
  expect(await api.deleteThread(ID, false)).toEqual({ keptBranch: null });
  expect(events).toEqual([{ type: "thread-deleted", threadId: ID }]);
});

it("keeps in mind a new thread that may not have started, for its project or the thread it forks", async () => {
  answer = () => ({ unconfirmed: true });
  const project = pairedId("trust", "p1");
  await expect(api.createThread({ projectId: project, prompt: "x" })).rejects.toThrow(/may or may not have started/);
  expect([unsure.get(startKey(project)), unsure.get(startKey(ID))]).toEqual([expect.stringMatching(/Look for it/), null]);
  // Not a second one until the user has checked, though a fork is another thread.
  asked.length = 0;
  await expect(api.createThread({ projectId: project, prompt: "x" })).rejects.toThrow(/Check whether your last thread started/);
  expect(asked).toEqual([]);
  await expect(api.createThread({ projectId: project, prompt: "x", fork: { threadId: ID, seq: 1 } })).rejects.toThrow(/may or may not/);
  unsure.set(startKey(project), null);
  expect([unsure.get(startKey(project)), unsure.get(startKey(ID))]).toEqual([null, expect.stringMatching(/Look for it/)]);
  unsure.set(startKey(ID), null);
});

it("starts threads and forks there, and won't fork across computers", async () => {
  answer = () => ({ outcome: { state: "done", value: "new1" } });
  const project = pairedId("trust", "p1");
  const created = await api.createThread({ projectId: project, prompt: "Do it\nnow", hideFromComputers: true, fork: { threadId: ID, seq: 4 } });
  expect(created).toEqual({ id: pairedId("trust", "new1"), title: "Do it" });
  expect(asked).toEqual([{ kind: "call", id: "p1", operation: expect.any(String), call: "createThread", args: [{ prompt: "Do it\nnow", fork: { threadId: "t1", seq: 4 } }] }]);
  // Files go by the ids that computer gave them, for a new thread and for a queued message.
  const files = [{ kind: "staged" as const, name: "a", upload: pairedPart(project, "up1"), size: 3 }];
  await api.createThread({ projectId: project, prompt: "x", attachments: files });
  expect(asked.at(-1)).toMatchObject({ args: [{ attachments: [{ upload: "up1" }] }] });
  await api.updateQueuedMessage(pairedPart(ID, "q1"), { editor: "e", text: "x", attachments: [{ ...files[0]!, upload: pairedPart(ID, "up2") }] });
  expect(asked.at(-1)).toMatchObject({ call: "updateQueuedMessage", args: ["q1", { attachments: [{ upload: "up2" }] }] });
  await expect(api.createThread({ projectId: project, prompt: "x", attachments: [{ ...files[0]!, upload: pairedPart(ID, "up2") }] })).rejects.toThrow("That isn't part of this thread.");
  await expect(api.createThread({ projectId: project, prompt: "x", fork: { threadId: "local", seq: 1 } })).rejects.toThrow(/own computer/);
  await expect(api.createThread({ projectId: project, prompt: "x", links: [{ target: "o/r#1", role: "implementing" }] })).rejects.toThrow(/Links/);
  expect(ran()).toEqual([]);
});

it("says why nothing can be done while the computer is offline, only shares to view, or is older", async () => {
  setPairedPeers([{ ...peer, online: false }]);
  await expect(api.renameThread(ID, "x")).rejects.toThrow(/Studio is offline/);
  setPairedPeers([{ ...peer, directory: { ...peer.directory!, control: false } }]);
  await expect(api.renameThread(ID, "x")).rejects.toThrow(/only shares its threads to view/);
  await expect(api.sideChat(ID)).rejects.toThrow(/only shares its threads to view/);
  await expect(api.getChanges(ID)).resolves.toBe("there");
  setPairedPeers([{ ...peer, features: ["threads/1"] }]);
  expect(takesCalls({ features: ["threads/1"] })).toBe(false);
  await expect(api.renameThread(ID, "x")).rejects.toThrow(/Update Nimis/);
  setPairedPeers([]);
  await expect(api.renameThread(ID, "x")).rejects.toThrow(/offline/);
  expect(ran()).toEqual([]);
});

it("holds the thread after a message that may not have arrived, until the user has checked", async () => {
  answer = () => ({ unconfirmed: true });
  await expect(api.sendMessage(ID, "hi")).rejects.toThrow(/may or may not have reached Studio/);
  expect(unsure.get(ID)).toMatch(/Look for it in the chat or its queue\. If it’s there, clear any unsent copy here\. Then choose I’ve checked/);
  // From anywhere on the page, review comments included.
  asked.length = 0;
  await expect(api.sendMessage(ID, "hi")).rejects.toThrow(/Check on your last message/);
  await expect(api.resendMessage(ID, "u")).rejects.toThrow(/Check on your last message/);
  expect(asked).toEqual([]);
  // Also once its threads weren't shared for a while, which forgets the conversation.
  setPairedPeers([{ ...peer, directory: undefined }]);
  setPairedPeers([peer]);
  await expect(api.sendMessage(ID, "hi")).rejects.toThrow(/Check on your last message/);
  unsure.set(ID, null);
  await expect(api.sendMessage(ID, "hi")).rejects.toThrow(/may or may not have reached Studio/);
  unsure.set(ID, null);
  await expect(api.resendMessage(ID, "u")).rejects.toThrow(/may or may not have reached Studio/);
  unsure.set(ID, null);
  await expect(api.draftCommitPr(ID, "commit" as never)).rejects.toThrow(/^Contact with Studio was lost\.$/);
  await expect(api.renameThread(ID, "x")).rejects.toThrow(/may or may not/);
  expect(unsure.get(ID)).toBeNull();
});

it("remembers what's unsure when Nimis starts again, until its computer is unlinked", async () => {
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) });
  unsure.set(ID, "Look.");
  unsure.set(startKey(ID), "Look for it.");
  vi.resetModules();
  const again = (await import("./pairedApi")).unsure;
  expect([again.get(ID), again.get(startKey(ID))]).toEqual(["Look.", "Look for it."]);
  again.pruneUnlinked(new Set(["trust"]));
  expect(again.get(startKey(ID))).toBe("Look for it.");
  again.pruneUnlinked(new Set(["other"]));
  expect([again.get(ID), again.get(startKey(ID)), saved.get("nimis.unsure")]).toEqual([null, null, "{}"]);
  for (const key of [ID, startKey(ID)]) unsure.set(key, null);
  vi.unstubAllGlobals();
});

it("lets go of a queued message once its computer is back, when its editor closed meanwhile", async () => {
  const message = pairedPart(ID, "q1");
  const told = () => asked.flatMap((r) => (r.kind === "call" ? [r.args] : []));
  setPairedPeers([{ ...peer, online: false }]);
  await expect(api.updateQueuedMessage(message, { editor: "e", editing: false })).rejects.toThrow(/offline/);
  // Nothing to let go of again when what failed was only a save.
  await expect(api.updateQueuedMessage(pairedPart(ID, "q2"), { editor: "e", text: "x" })).rejects.toThrow(/offline/);
  expect(told()).toEqual([]);
  setPairedPeers([peer]);
  setPairedPeers([peer]);
  await vi.waitFor(() => expect(told()).toEqual([["q1", { editor: "e", editing: false }]]));
});

it("asks again to let go of a queued message only when that may help", async () => {
  const release = () => api.updateQueuedMessage(pairedPart(ID, "q1"), { editor: "e", editing: false });
  const render = async () => {
    for (let i = 0; i < 5; i++) {
      setPairedPeers([peer]);
      await new Promise((done) => setTimeout(done));
    }
  };
  // Its computer said no, as for a message sent meanwhile, or it had only just gone, which looks the same. A few tries tell.
  answer = () => { throw new Error("That message isn't in the queue any more."); };
  await expect(release()).rejects.toThrow(/isn't in the queue/);
  await render();
  await render();
  expect(asked).toHaveLength(4);
  // Back after being away, it's asked again.
  setPairedPeers([{ ...peer, online: false }]);
  await render();
  expect(asked).toHaveLength(7);
  // Its answer never came.
  answer = () => ({ unconfirmed: true });
  await expect(release()).rejects.toThrow(/may or may not/);
  answer = () => ({ outcome: { state: "done", value: undefined } });
  await render();
  expect(asked).toHaveLength(9);
  // Nor did the one for opening an editor, which then stays closed.
  answer = () => ({ unconfirmed: true });
  await expect(api.updateQueuedMessage(pairedPart(ID, "q1"), { editor: "e", editing: true })).rejects.toThrow(/may or may not/);
  answer = () => ({ outcome: { state: "done", value: undefined } });
  await render();
  expect(asked).toHaveLength(11);
  expect(asked.at(-1)).toMatchObject({ args: ["q1", { editor: "e", editing: false }] });
});

it("lets go of a queued message by itself when that's found to have failed only after its computer was back", async () => {
  vi.useFakeTimers();
  try {
    const q = pairedPart(ID, "q1");
    const told = () => asked.flatMap((r) => (r.kind === "call" ? [(r.args[1] as { editor: string }).editor] : []));
    let failing = true;
    answer = () => { if (failing) throw new Error("The other computer didn't get this. Try again."); return { outcome: { state: "done" } }; };
    await expect(api.updateQueuedMessage(q, { editor: "e", editing: false })).rejects.toThrow(/didn't get this/);
    // Opening it again fails too, which mustn't forget that it's still held, nor another window's.
    await expect(api.updateQueuedMessage(q, { editor: "e", editing: true })).rejects.toThrow(/didn't get this/);
    await expect(api.updateQueuedMessage(q, { editor: "f", editing: false })).rejects.toThrow(/didn't get this/);
    failing = false;
    asked = [];
    // Nothing else has the app look at the linked computers.
    await vi.advanceTimersByTimeAsync(2500);
    expect(told().sort()).toEqual(["e", "f"]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(told()).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it("never leaves a queued message held without its editor, nor lets go of one that's open", async () => {
  vi.useFakeTimers();
  try {
    type Change = "open" | "close" | "save";
    /** Its computer does it, refuses it, or does it but its answer is lost. */
    type Way = "done" | "refused" | "lost";
    const each = <T, R>(choices: readonly T[], then: (choice: T) => R[]): R[] => choices.flatMap(then);
    const ways: Way[] = ["done", "refused", "lost"];
    const cases = each<Change, [Change[], Way[], number[]]>(["close", "save"], (first) => each([["open"], ["open", "close"], ["open", "save"]] as Change[][], (rest) => {
      const changes: Change[] = ["open", first, ...rest];
      const all = <T>(choices: readonly T[], n: number): T[][] => (n ? each(choices, (c) => all(choices, n - 1).map((more) => [c, ...more])) : [[]]);
      return each(all(ways, changes.length), (answers) => all(changes.length > 3 ? [10, 700] : [10, 700, 2700], changes.length - 1).map((waits) => [changes, answers, waits] as [Change[], Way[], number[]]));
    }));
    expect(cases.length).toBeGreaterThan(2000);
    for (const [changes, answers, waits] of cases) {
      const name = JSON.stringify([changes, answers, waits]);
      let held = false, open: number | null = null, saves = 0;
      const told: [editing: boolean | undefined, way: Way][] = [];
      const left = [...answers];
      asked = [];
      answer = async (request) => {
        // An earlier one takes longer, so one that didn't wait for it would arrive first.
        await new Promise((done) => setTimeout(done, Math.max(100, 400 - 100 * asked.length)));
        const way = left.shift() ?? "done";
        const { editing } = (request as unknown as { args: [string, { editing?: boolean }] }).args[1];
        told.push([editing, way]);
        if (way === "refused") throw new Error("The other computer didn't get this. Try again.");
        held = !!editing;
        return (way === "lost" ? { unconfirmed: true } : { outcome: { state: "done" } }) as never;
      };
      const q = pairedPart(ID, "q1");
      // As the queue's panel does it.
      const make = (change: Change, i: number) => {
        // It only offers to open what isn't open, and to close or save what is.
        if ((change === "open") !== (open === null)) return;
        const edit = change === "open" ? i : open;
        if (change === "open") open = i;
        if (change === "close") open = null;
        if (change === "save") saves++;
        const patch = change === "save" ? { text: "x" } : { editing: change === "open" };
        void api.updateQueuedMessage(q, { editor: "e", ...patch }).then(() => { if (change === "save" && open === edit) open = null; }, () => { if (change === "open" && open === edit) open = null; });
      };
      for (const [i, change] of changes.entries()) {
        make(change, i);
        // The next is made before this is answered, once it was, or as Nimis asks again to let go of the message.
        await vi.advanceTimersByTimeAsync(waits[i] ?? 0);
      }
      await vi.advanceTimersByTimeAsync(15_000);
      if (held) expect(open, name).not.toBeNull();
      // What was typed is sent, even if the editor was closed or opened again since.
      expect(told.filter(([editing]) => editing === undefined), name).toHaveLength(saves);
      // Nothing comes after an opening that worked, if that was the last change.
      const opened = told.findLastIndex(([editing]) => editing);
      if (open !== null && told[opened]![1] === "done" && !told.slice(opened).some(([editing]) => editing === undefined)) expect([held, told.length], name).toEqual([true, opened + 1]);
    }
  } finally {
    vi.useRealTimers();
  }
});

it("doesn't close a queued message's editor for a moment when it was closed and opened again before that could be told", async () => {
  const change = (editing: boolean) => api.updateQueuedMessage(pairedPart(ID, "q1"), { editor: "e", editing });
  const first = change(true);
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  await Promise.all([first, change(false), change(true)]);
  expect(asked.map((r) => (r.kind === "call" ? r.args[1] : null))).toEqual([{ editor: "e", editing: true }, { editor: "e", editing: true }]);
});

it("doesn't use up its tries at letting go when the app only renders again", async () => {
  vi.useFakeTimers();
  try {
    const same = [peer];
    setPairedPeers(same);
    let failing = true;
    answer = () => { if (failing) throw new Error("The other computer didn't get this. Try again."); return { outcome: { state: "done" } }; };
    await expect(api.updateQueuedMessage(pairedPart(ID, "q1"), { editor: "e", editing: false })).rejects.toThrow(/didn't get this/);
    for (let i = 0; i < 10; i++) {
      setPairedPeers(same);
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(asked).toHaveLength(1);
    failing = false;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(asked).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it("lets go of a queued message whose window closed before its computer had answered", async () => {
  vi.useFakeTimers();
  const on: Record<string, (() => void)[]> = {}, storage = new Map<string, string>();
  vi.stubGlobal("addEventListener", (name: string, listener: () => void) => void (on[name] ??= []).push(listener));
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => void storage.set(key, value), removeItem: (key: string) => void storage.delete(key) });
  try {
    const q = pairedPart(ID, "left"), told = () => asked.flatMap((r) => (r.kind === "call" && r.args[0] === "left" ? [r.args[1]] : []));
    // Another window closed the same way before.
    storage.set("nimis.leftQueueEdits", JSON.stringify([[pairedPart(ID, "other"), "f"]]));
    const change = (patch: object) => void api.updateQueuedMessage(q, { editor: "e", ...patch }).catch(() => {});
    api = withPairedThreads(here as unknown as NimisApi);
    answer = () => new Promise(() => {});
    change({ editing: true });
    change({ text: "x" });
    await vi.advanceTimersByTimeAsync(100);
    expect(told()).toEqual([{ editor: "e", editing: true }]);
    on.beforeunload!.at(-1)!();
    // As the page does on its way out.
    change({ editing: false });
    await Promise.resolve().then(() => {});
    on.pagehide!.at(-1)!();
    await vi.advanceTimersByTimeAsync(0);
    expect(told()).toEqual([{ editor: "e", editing: true }, { editor: "e", text: "x" }, { editor: "e", editing: false }]);

    // Nimis starts again, and that last one never arrived.
    vi.resetModules();
    const next = await import("./pairedApi");
    asked = [];
    answer = () => ({ outcome: { state: "done", value: undefined } });
    next.withPairedThreads(here as unknown as NimisApi);
    next.setPairedPeers([]);
    next.setPairedPeers([{ ...peer, online: false }]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(told()).toEqual([]);
    next.setPairedPeers([peer]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(told()).toEqual([{ editor: "e", editing: false }]);
    expect(asked).toContainEqual(expect.objectContaining({ args: ["other", { editor: "f", editing: false }] }));
    expect(storage.size).toBe(0);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("answers a paused queue with ids this computer can act on", async () => {
  answer = () => ({ outcome: { state: "done", value: { threadId: "t1", paused: "user", items: [{ id: "q1", threadId: "t1", text: "later" }] } } });
  expect(await api.pauseQueue(ID)).toMatchObject({ threadId: ID, items: [{ id: pairedPart(ID, "q1"), threadId: ID }] });
});

it("keeps a closed page's conversation only while its thread is shared", async () => {
  const session = pairedSession(ID);
  await session.load();
  setPairedPeers([{ ...peer, online: false, directory: undefined }]);
  setPairedPeers([peer]);
  expect(pairedSession(ID)).toBe(session);
  // Hidden or deleted there.
  setPairedPeers([{ ...peer, directory: { ...peer.directory!, threads: [] } }]);
  expect(pairedSession(ID)).not.toBe(session);
});

it("counts the changes of a thread whose page is closed, for going back to it", async () => {
  answer = () => ({ conversation: conversation({ page: { totals: { files: 2 }, settings: {} } as never }), events: [] });
  await pairedSession(ID).load();
  here.changeTotals!.mockResolvedValue({ t0: { files: 1 } });
  expect(await api.changeTotals()).toEqual({ t0: { files: 1 }, [ID]: { files: 2 } });
});

it("keeps speech on this computer, which doesn't know the thread", async () => {
  await api.transcribe("audio" as never, { threadId: ID });
  expect(here.transcribe).toHaveBeenCalledWith("audio", {});
  expect(asked).toEqual([]);
});

it("reads the conversation once, then passes on what changes as this computer's own events", async () => {
  vi.useFakeTimers();
  try {
    const events: BackendEvent[] = [];
    api.onEvent((e) => events.push(e));
    const session = pairedSession(ID);
    const close = session.open();
    await vi.advanceTimersByTimeAsync(0);
    expect((await api.getEvents(ID)).map((e) => [e.seq, e.threadId])).toEqual([[1, ID], [2, ID]]);
    const { thread } = session.get().conversation!;
    expect(thread).toMatchObject({ id: ID, links: [{ threadId: ID }] });
    expect((await api.getQueue(ID)).items).toMatchObject([{ id: pairedPart(ID, "q1"), threadId: ID }]);
    events.length = 0;

    answer = (request) => request.kind === "read" ? { conversation: conversation({ partial: "Typing", queue: { threadId: "t1", paused: null, items: [] } as never }), events: [3].filter((n) => n > request.after).map(stored) } : {};
    await vi.advanceTimersByTimeAsync(2000);
    expect(events.map((e) => e.type)).toEqual(["thread-event", "thread-partial", "queue-updated"]);
    expect(asked.filter((r) => r.kind === "read").map((r) => (r as { after: number }).after).slice(0, 2)).toEqual([0, 2]);
    // What stayed the same is the same object, so the page needn't render for it.
    expect(session.get().conversation!.thread).toBe(thread);

    // Offline, what was read stays, and it carries on from there once it's back.
    const online = answer;
    answer = () => { throw new Error("Offline."); };
    await vi.advanceTimersByTimeAsync(3000);
    expect(session.get()).toMatchObject({ error: "Offline.", loaded: true });
    answer = online;
    await vi.advanceTimersByTimeAsync(3000);
    expect(session.get().error).toBeNull();
    expect(events.filter((e) => e.type === "thread-event")).toHaveLength(1);

    answer = () => ({ missingThread: true });
    await vi.advanceTimersByTimeAsync(3000);
    expect(session.get()).toMatchObject({ missing: true, conversation: null, loaded: false });
    expect(session.events).toEqual([]);
    close();
    const reads = asked.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(asked).toHaveLength(reads);
  } finally {
    vi.useRealTimers();
  }
});

it("bounds a cached linked page while delayed history arrives, both reading and following", async () => {
  vi.useFakeTimers();
  try {
    const session = pairedSession(ID);
    let end = 500;
    answer = async request => {
      if (request.kind !== "read") return {};
      await new Promise(resolve => setTimeout(resolve, 50));
      const count = Math.min(500, end - request.after);
      return {
        conversation: conversation({ more: request.after + count < end }),
        events: Array.from({ length: count }, (_, i) => stored(request.after + i + 1)),
      };
    };
    const close = session.open();
    await vi.advanceTimersByTimeAsync(60);
    close();
    end = 2000;
    const reopened = pairedSession(ID);
    const stop = reopened.open();
    let events: StoredEvent[] = [];
    const sync = timelineSync(ID, {
      getEvents: api.getEvents, toolOutput: api.toolOutput, leaveOutOldOutput: true,
      setEvents: next => { events = next; }, loaded: vi.fn(), missing: vi.fn(), gaps: vi.fn(), onError: vi.fn(),
    });
    const off = api.onEvent(sync.onEvent);
    await sync.load();
    expect(events).toHaveLength(500);
    const reading = { range: restoredWindow(500, { from: 460, to: 500 }), rows: 500 };
    const latest = { range: restoredWindow(500, "bottom"), rows: 500 };
    for (const rows of [1000, 1500, 2000]) {
      await vi.advanceTimersByTimeAsync(55);
      expect(events).toEqual(reopened.events);
      expect(events).toHaveLength(rows);
      for (const page of [reading, latest]) {
        page.range = windowAfterGrowth(page, rows, page === latest);
        page.rows = rows;
      }
      expect(reading.range.from).toBe(460);
      expect(reading.range.to).toBeLessThan(600);
      expect(latest.range).toEqual({ from: rows - 40, to: undefined });
    }
    off();
    stop();
    sync.cancel();
  } finally {
    vi.useRealTimers();
  }
});

it("is current once what was missed while its page was closed has been shown", async () => {
  vi.useFakeTimers();
  try {
    const session = pairedSession(ID);
    const live: number[] = [];
    api.onEvent((e) => e.type === "thread-event" && live.push(e.event.seq));
    let close = session.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(session.get()).toMatchObject({ loaded: true, current: false });
    await vi.advanceTimersByTimeAsync(2000);
    expect(session.get().current).toBe(true);
    close();
    const before = answer;
    answer = (request) => request.kind === "read" ? { conversation: conversation(), events: [3, 4].filter((n) => n > request.after).map(stored) } : before(request);
    close = session.open();
    expect(session.get().current).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    // Replies that came meanwhile arrive as if live, but aren't to be read aloud.
    expect([live, session.get().current]).toEqual([[3, 4], false]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(session.get().current).toBe(true);
    // The same goes for what came while the computer was away.
    const online = answer;
    answer = () => { throw new Error("Offline."); };
    await vi.advanceTimersByTimeAsync(3000);
    expect(session.get().current).toBe(false);
    // It can take several reads to catch up, none of which is current yet.
    let left = 2;
    answer = (request) => request.kind === "read" ? { conversation: conversation({ more: --left > 0 }), events: [5, 6].filter((n) => n > request.after).slice(0, 1).map(stored) } : online(request);
    while (session.events.at(-1)!.seq < 6) {
      expect(session.get().current).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect([left, session.get().current]).toEqual([0, false]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(session.get().current).toBe(true);
    close();
  } finally {
    vi.useRealTimers();
  }
});

it("passes on what runs in the thread, its changes, browser and side chat, and lists them with this computer's", async () => {
  vi.useFakeTimers();
  try {
    const events: BackendEvent[] = [];
    api.onEvent((e) => events.push(e));
    here.liveTasks = vi.fn();
    const close = pairedSession(ID).open();
    const { page } = conversation();
    let now = { ...page!, sideChat: "a" }, exchanges = "first", broken = false;
    let hold: Promise<void> | undefined;
    answer = async (request) => {
      if (request.kind === "read") return { conversation: conversation({ page: now }), events: [] };
      const value = exchanges;
      await hold;
      if (broken) throw new Error("Offline.");
      return { value };
    };
    await vi.advanceTimersByTimeAsync(2000);
    [events.length, asked.length] = [0, 0];
    const [tasks, totals] = [{ taskIds: ["x"], subagents: 1, otherTasks: 0 }, { files: 2, added: 3, removed: 1 }];
    now = { ...now, tasks, totals, browser: { threadId: "t1", url: "http://localhost" } } as never;
    await vi.advanceTimersByTimeAsync(2000);
    expect(events).toEqual([
      { type: "tasks-changed", threadId: ID, ...tasks }, { type: "changes-updated", threadId: ID, totals },
      { type: "browser-updated", threadId: ID, state: { threadId: ID, url: "http://localhost" } },
    ]);
    const listing = withPairedThreads({ ...here, liveTasks: async () => ({ local: tasks }), changeTotals: async () => ({}) } as unknown as NimisApi);
    expect(await listing.liveTasks()).toEqual({ local: tasks, [ID]: tasks });
    expect(await listing.changeTotals()).toEqual({ [ID]: totals });

    // The side chat: one read at a time, again for what changed meanwhile, and again after one that failed.
    const chats = () => events.flatMap((e) => (e.type === "side-chat-updated" ? [e.exchanges] : []));
    const reads = () => asked.filter((r) => r.kind === "fetch" && r.call === "sideChat").length;
    let release!: () => void;
    hold = new Promise((resolve) => (release = resolve));
    now = { ...now, sideChat: "b" };
    await vi.advanceTimersByTimeAsync(2000);
    [now, exchanges] = [{ ...now, sideChat: "c" }, "second"];
    await vi.advanceTimersByTimeAsync(4000);
    expect([reads(), chats()]).toEqual([1, []]);
    release();
    await vi.advanceTimersByTimeAsync(2000);
    expect([reads(), chats()]).toEqual([2, ["first", "second"]]);
    [now, exchanges, broken] = [{ ...now, sideChat: "d" }, "third", true];
    await vi.advanceTimersByTimeAsync(2000);
    broken = false;
    await vi.advanceTimersByTimeAsync(2000);
    expect(chats()).toEqual(["first", "second", "third"]);
    const settled = reads();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(reads()).toBe(settled);
    close();
  } finally {
    vi.useRealTimers();
  }
});

it("calls a computer what the sidebar does, telling two of one name apart", () => {
  setPairedPeers([peer, { ...peer, trustId: "other", device: "other-device" }]);
  expect(machineOf(ID)).toBe("Studio · studio-d");
});

it("asks a linked computer for its own models and settings, never this one's", async () => {
  answer = () => ({ value: [{ provider: "codex" }] });
  expect(await fetchThere(ID, "providerStatus")).toEqual([{ provider: "codex" }]);
  expect(asked).toEqual([{ kind: "fetch", id: "t1", call: "providerStatus", args: [] }]);
  expect(ran()).toEqual([]);
});

it("names a linked thread, its parts and its computer from its id", () => {
  expect(pairedRef(pairedPart(ID, "q1"))).toEqual({ trustId: "trust", id: "t1", thread: ID, part: "q1" });
  for (const id of ["t1", "", "paired/", "paired/trust", null, undefined, 4]) expect(pairedRef(id)).toBeNull();
  expect([ownId(ID), ownId("t1")]).toEqual(["t1", "t1"]);
  expect([machineOf(ID), machineOf("t1"), machineOf(null)]).toEqual(["Studio", null, null]);
  expect(pairedThread("trust", { id: "t1", parentId: "t0", links: [] } as unknown as Thread)).toMatchObject({ id: ID, parentId: "t0" });
});

it("keeps drafts for linked threads while their computer is linked", () => {
  const store = new DraftStore(() => undefined);
  store.set(threadDraftKey(ID), "kept");
  store.set(threadDraftKey("gone"), "dropped");
  store.prune(new Set(), new Set());
  expect([store.get(threadDraftKey(ID)), store.get(threadDraftKey("gone"))]).toEqual(["kept", ""]);
  store.pruneUnlinked(new Set(["trust"]));
  expect(store.get(threadDraftKey(ID))).toBe("kept");
  store.pruneUnlinked(new Set(["other"]));
  expect(store.get(threadDraftKey(ID))).toBe("");
});

it("routes queue controls to the owning computer and never falls back locally", async () => {
  const change = { action: "drain", enabled: true } as const;
  await controlBuildThere("trust", change);
  expect(asked).toMatchObject([{ kind: "call", call: "controlBuild", id: "slots", args: [change] }]);
  setPairedPeers([]);
  await expect(controlBuildThere("trust", change)).rejects.toThrow(/offline/);
  expect(ran()).toEqual([]);
});

it("routes dashboard cards, linked reports and a confirmed stack to their named computers", async () => {
  const item = pairedPart(ID, "item");
  const original = { id: "item", threadId: "t1", projectId: "p", leadId: null, answer: null };
  answer = (request) =>
    request.kind === "call"
      ? { outcome: { state: "done", value: request.call === "answerDashboardItem" ? { item: original, status: "done" } : original } }
      : { value: "there" };
  await api.dismissDashboardItem(item, 2);
  expect((await api.reopenDashboardItem(item)).id).toBe(item);
  await api.organizeOutcome(item, 2, "save");
  expect((await api.answerDashboardItem({ id: item, revision: 2, choice: "Keep", replaces: pairedPart(ID, "prior") })).item.threadId).toBe(ID);
  expect(asked).toMatchObject([
    { call: "dismissDashboardItem", id: "t1", args: ["item", 2] },
    { call: "reopenDashboardItem", id: "t1", args: ["item"] },
    { call: "organizeOutcome", id: "t1", args: ["item", 2, "save"] },
    { call: "answerDashboardItem", id: "t1", args: ["item", { choice: "Keep", revision: 2, replaces: "prior" }] },
  ]);
  const target = { threadId: ID, ref: "a/b#1", revision: "r" };
  await api.dashboardDescription(target);
  await api.latestReply(ID);
  expect(asked.slice(-2)).toMatchObject([
    { call: "dashboardDescription", args: [{ ...target, threadId: "t1" }] },
    { call: "latestReply", id: "t1" },
  ]);
  here.desktop.mockResolvedValueOnce({ sent: "queued" });
  const input = { text: "Ship the stack", target: { stack: [target, { threadId: "here", ref: "a/b#2", revision: "s" }] } };
  expect(await api.dashboardReply(ID, input)).toBe("queued");
  expect(here.desktop).toHaveBeenLastCalledWith({ op: "review", id: ID, input });
  expect(here.dashboardReply).not.toHaveBeenCalled();
});

it("doesn't tell a user that a linked review wasn't sent after losing its receipt",async()=>{
  const target={threadId:ID,ref:"a/b#1",revision:"r"};
  for(const text of ["Ship it","Check this please"]){
    here.desktop.mockResolvedValueOnce({unconfirmed:true});
    await expect(api.dashboardReply(ID,{target,text})).rejects.toThrow(/Couldn't reach Nimis/);
  }
  expect(here.dashboardReply).not.toHaveBeenCalled();
});
