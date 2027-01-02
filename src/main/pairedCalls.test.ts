// What a linked desktop's thread page may do here, checked from the other desktop. x (on a) looks at y (on b).
import { execFileSync } from "node:child_process";
import { realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { call, freePort, pair } from "../test/pairedClient";
import { RemoteAccess, type CallTable } from "./remote";
import { heldDirectories, withDirectories, type DesktopResponse } from "@shared/desktop";
import { operationId } from "../renderer/src/operationId";
import { expect, it, onTestFinished, vi } from "vitest";
import { PAIRED_CALLS, PAIRED_CALLS_FEATURE, pairedRule, PAIRED_ARGUMENTS_BYTES, PAIRED_CHUNK_BYTES, PAIRED_DOWNLOAD_BYTES, type PairedCall, type PairedFetch } from "@shared/pairedCalls";
import type { SideExchange } from "@shared/sideChat";
import { replyBlock } from "@shared/messageRefs";
import { forkPoints } from "@shared/forks";
import { rollbackPoints } from "@shared/rollback";
import { queueDraft } from "../renderer/src/queueView";
import { NO_PROJECT, type NimisApi, type ProviderStatus, type RollbackPreview, type Settings, type ThreadEvent } from "@shared/types";
import { waitFor } from "../test/helpers";
import { setup, unpaired } from "../test/pairedDesktops";
import { legacyPair } from "../test/legacyPair";
import type { z } from "zod";
import { createHandlers } from "./api";
import { questionSource } from "./linkedQuestions";
import type { ARGS } from "./pairedCalls";
import { PairedThreads } from "./pairedThreads";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

/** With `old`, paired the way that let a computer share its threads only to be read. */
async function linked(old = false, lan = false) {
  let t: Awaited<ReturnType<typeof unpaired>>;
  if (old) {
    t = await unpaired(false);
    Object.assign(t, await legacyPair(t.a, t.b));
  } else t = await setup(lan);
  const { b, x, y } = t;
  // As the app and the sandbox do on starting.
  createHandlers(b.backend, { openPath: async () => {}, launch: async () => {} } as never);
  const target = () => ({ device: x.state().device!, trustId: x.state().trustId!, grant: x.state().directory?.grant ?? "" });
  const fetch = async (id: string, call: PairedFetch, ...args: unknown[]) => (await x.ui({ op: "thread", ...target(), request: { kind: "fetch", id, call, args } })).value;
  const send = (id: string, call: PairedCall, args: unknown[], operation = randomUUID()) => x.ui({ op: "thread", ...target(), request: { kind: "call", id, operation, call, args } });
  const act = async (id: string, call: PairedCall, ...args: unknown[]) => {
    const { outcome, unconfirmed } = await send(id, call, args);
    expect(unconfirmed).toBeUndefined();
    return outcome!.state === "done" ? outcome!.value : undefined;
  };
  const start = async (extra: Partial<Parameters<typeof b.backend.createThread>[0]> = {}) => {
    const thread = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "hello", title: "Work", permissionMode: "auto", ...extra });
    if (!t.hold.b) await waitFor(() => b.statusOf(thread.id) === "idle", "idle thread");
    return thread.id;
  };
  const share = async (access: "view" | "control" | "off") => {
    await y.ui({ op: "sharing", trustId: y.state().trustId!, access });
    await x.poll();
  };
  const upload = async (id: string, data: Buffer) => {
    const upload = await act(id, "startUpload", data.length) as string;
    for (let at = 0; at < data.length; at += PAIRED_CHUNK_BYTES) await act(id, "uploadChunk", upload, at, data.subarray(at, at + PAIRED_CHUNK_BYTES).toString("base64"));
    return upload;
  };
  return { ...t, target, fetch, send, act, start, share, upload };
}

it("uses the current linked grant through Remote access, including for an already paired phone", async () => {
  const { a, b, start, share } = await linked(true);
  const handlers = createHandlers(a.backend, { openPath: async () => {}, launch: async () => {} } as never);
  const remote = new RemoteAccess({
    store: a.store, serveApp: (_req, res) => res.end(), onChange: () => {},
    proposal: id => a.backend.remoteProposal(id), approvalThread: id => a.backend.approvalThread(id),
  });
  onTestFinished(() => remote.stop());
  await remote.start(handlers as unknown as CallTable);
  const port = await freePort();
  await remote.update({ enabled: true, port });
  const phone = { base: `http://127.0.0.1:${port}` };
  const cookie = (await pair(phone, remote.startPairing().pairing!.code)).headers.get("set-cookie")!.split(";")[0];
  const ask = (action: unknown) => call(phone, "desktop", [action], cookie);
  const result = async (action: unknown) => await (await ask(action)).json() as DesktopResponse;
  const state = async (have?: string[]) => (await result({ op: "state", have })).state!;
  const id = await start();
  const assistant = await b.backend.createAssistant({ permissionMode: "auto" });
  await share("control");
  const first = await state();
  const peer = first.peers![0];
  const target = { op: "thread", device: peer.device, trustId: peer.trustId, grant: peer.directory!.grant };
  const read = { ...target, request: { kind: "read", id, after: 0 } };
  const capacity = { action: "capacity", limit: 2 };
  expect((await call(phone, "controlBuild", [capacity], cookie)).ok).toBe(true);
  expect(await (await call(phone, "buildQueue", [], cookie)).json()).toMatchObject({ limit: 2 });
  const build = { ...target, request: { kind: "call", id: "slots", operation: operationId(), call: "controlBuild", args: [{ ...capacity, limit: 3 }] } };
  expect((await result(build)).outcome?.state).toBe("done");
  expect(b.backend.buildQueue().limit).toBe(3);
  expect(a.backend.buildQueue().limit).toBe(2);
  expect((await call(phone, "desktop", [read])).ok).toBe(false);
  const next = await state(heldDirectories(first));
  expect(next.peers![0].directory).toBeUndefined();
  expect(withDirectories(first, next)?.peers![0].directory).toEqual(peer.directory);
  expect((await result(read)).conversation?.page).toBeDefined();
  expect((await result({ ...target, request: { ...read.request, id: assistant.id } })).conversation?.thread.assistant).toBe(true);
  const send = { ...target, request: { kind: "call", id, operation: operationId(), call: "sendMessage", args: ["Continue"] } };
  expect((await result(send)).outcome?.state).toBe("done");
  await waitFor(() => b.statusOf(id) === "idle", "phone reply");
  expect(JSON.stringify((await result(read)).events)).toContain("Continue");
  expect(a.backend.getThread(id)).toBeFalsy();
  await share("view");
  expect((await ask(read)).ok).toBe(false);
  const view = (await state()).peers![0].directory!;
  expect(view.control).toBe(false);
  await expect(ask({ ...build, grant: view.grant, request: { ...build.request, operation: operationId() } })).resolves.toMatchObject({ ok: false });
  expect((await ask({ ...build, request: { ...build.request, operation: operationId() } })).ok).toBe(false);
  expect((await ask({ ...read, grant: view.grant })).ok).toBe(true);
  expect((await ask({ ...send, grant: view.grant, request: { ...send.request, operation: operationId() } })).ok).toBe(false);
  await share("off");
  expect((await state()).peers![0].directory).toBeUndefined();
  expect((await ask({ ...read, grant: view.grant })).ok).toBe(false);
  remote.revoke(null);
  expect((await ask({ op: "state" })).status).toBe(401);
});

it("carries out the thread page's calls on the thread's own computer", async () => {
  const { a, b, fetch, act, start } = await linked();
  const id = await start();
  await act(id, "renameThread", "Renamed from afar");
  await act(id, "setEffort", "high");
  await act(id, "snoozeThread", 60);
  expect(b.backend.getThread(id)).toMatchObject({ title: "Renamed from afar", effort: "high", snoozedUntil: expect.any(Number) });
  await act(id, "unsnoozeThread");
  writeFileSync(join(b.repo, "new.txt"), "from b\n");
  expect(await fetch(id, "getChanges")).toMatchObject({ uncommitted: [expect.objectContaining({ path: "new.txt" })] });
  expect(await fetch(id, "getFileDiff", "uncommitted", "new.txt", true)).toContain("from b");
  expect((await fetch(id, "providerStatus") as ProviderStatus[]).map((p) => p.provider)).toContain("claude");
  await act(id, "settleThread");
  expect(b.backend.getThread(id)!.settledAt).not.toBeNull();
  expect(a.backend.listThreads()).toEqual([]);
});

it("sends messages, and queues, edits, reorders and removes them", async () => {
  const { b, hold, fetch: _, act, start } = await linked();
  hold.b = true;
  const id = await start();
  await waitFor(() => b.statusOf(id) === "running", "turn");
  for (const text of ["one", "two", "three"]) await act(id, "sendMessage", text, [], false, [], true);
  const texts = () => b.backend.getQueue(id).items.map((m) => m.text);
  const ids = b.backend.getQueue(id).items.map((m) => m.id);
  await act(id, "reorderQueue", [ids[2], ids[0], ids[1]]);
  expect(texts()).toEqual(["three", "one", "two"]);
  const editor = randomUUID();
  await act(id, "updateQueuedMessage", ids[0], { editor, editing: true });
  await act(id, "updateQueuedMessage", ids[0], { editor, text: "one, edited" });
  await act(id, "removeQueuedMessage", ids[1]);
  expect(texts()).toEqual(["three", "one, edited"]);
  expect(await act(id, "pauseQueue")).toMatchObject({ threadId: id, paused: expect.any(String) });
  await act(id, "interruptThread", true);
  expect(b.backend.getQueue(id).items).toHaveLength(2);
});

it("steers or queues a message as chosen on the other computer, whatever else waits", async () => {
  const { b, hold, act, start, upload } = await linked();
  hold.b = true;
  const id = await start();
  await waitFor(() => b.statusOf(id) === "running", "turn");
  const texts = () => b.backend.getQueue(id).items.map((m) => m.text);
  const said = () => b.backend.getEvents(id).flatMap(({ event: e }) => (e.kind === "user" ? [e.text] : []));
  // Without names to mark, as the message box sends most.
  const send = (text: string, later: boolean, ...files: object[]) => act(id, "sendMessage", text, files, false, undefined, later);
  await act(id, "sendMessage", "for later", undefined, undefined, undefined, true);
  await send("use tabs", false);
  expect([texts(), said()]).toEqual([["for later"], ["hello", "use tabs"]]);
  await act(id, "pauseQueue");
  await send("and this file", false, { kind: "staged", name: "dot.png", upload: await upload(id, PNG), size: PNG.length });
  await send("later too", true);
  expect([texts(), said()]).toEqual([["for later", "later too"], ["hello", "use tabs", "and this file"]]);
  expect(b.backend.getEvents(id).at(-1)!.event).toMatchObject({ fromUser: true, attachments: [{ kind: "image", name: "dot.png" }] });
  // One that joins by itself, as a comment on changes, minds the pause as it does there. A command needs a turn of its own.
  await act(id, "sendMessage", "a comment");
  await send("/context", false);
  expect(texts()).toEqual(["for later", "later too", "a comment", "/context"]);
});

it("steers a worker of the computer it's looked at from only when that's chosen", async () => {
  const { b, hold, act, start } = await linked();
  hold.b = true;
  const id = await start();
  await waitFor(() => b.statusOf(id) === "running", "turn");
  vi.spyOn(b.backend["desktops"], "inbound").mockReturnValue(true as never);
  await act(id, "sendMessage", "a comment");
  await act(id, "sendMessage", "use tabs", [], false, [], false);
  expect(b.backend.getQueue(id).items.map((m) => m.text)).toEqual(["a comment"]);
  expect(b.backend.getEvents(id).at(-1)!.event).toMatchObject({ kind: "user", text: "use tabs" });
});

it("sends a steered message as any other once the turn has ended", async () => {
  const { b, act, start } = await linked();
  const id = await start();
  await act(id, "sendMessage", "one more thing", [], false, [], false);
  await waitFor(() => b.backend.getEvents(id).some(({ event: e }) => e.kind === "user" && e.text === "one more thing"), "message");
  expect(b.backend.getQueue(id).items).toEqual([]);
});

it("only touches queued messages of the thread it names", async () => {
  const { b, hold, send, act, start } = await linked();
  hold.b = true;
  const [mine, other] = [await start(), await start()];
  await waitFor(() => b.statusOf(other) === "running", "turn");
  b.backend.sendUserMessage(other, "theirs");
  const [{ id: theirs }] = b.backend.getQueue(other).items;
  for (const [call, ...args] of [["removeQueuedMessage"], ["sendQueuedMessage", "steer"], ["updateQueuedMessage", { editor: "e", text: "changed" }]] as const)
    await expect(send(mine, call, [theirs, ...args])).rejects.toThrow(/isn't in the queue/);
  expect(b.backend.getQueue(other).items).toMatchObject([{ id: theirs, text: "theirs" }]);
  await act(other, "removeQueuedMessage", theirs);
  expect(b.backend.getQueue(other).items).toEqual([]);
});

it("attaches files that came in pieces, an image as an image", async () => {
  const { b, hold, act, fetch, start, upload } = await linked();
  const id = await start();
  const text = Buffer.alloc(PAIRED_CHUNK_BYTES + 1000, "words ");
  const [image, file] = [await upload(id, PNG), await upload(id, text)];
  await act(id, "sendMessage", "look", [
    { kind: "staged", name: "dot.png", upload: image, size: PNG.length },
    { kind: "staged", name: "notes.txt", upload: file, size: text.length },
  ]);
  const sent = () => b.backend.getEvents(id).map((e) => e.event).find((e): e is Extract<ThreadEvent, { kind: "user" }> => e.kind === "user" && e.text === "look");
  await waitFor(() => !!sent(), "message");
  const attachments = sent()!.attachments as { kind: string; name: string; path?: string; file?: string }[];
  expect(attachments).toMatchObject([{ kind: "image", name: "dot.png" }, { kind: "file", name: "notes.txt", path: expect.any(String) }]);
  expect(await fetch(id, "toolImage", attachments[0]!.file)).toContain("data:image/png;base64,");
  expect(Buffer.from(await fetch(id, "readAttachment", attachments[1]!.path) as string, "base64").equals(text)).toBe(true);
  // Editing one that waits keeps the files it has.
  hold.b = true;
  const busy = await start();
  await waitFor(() => b.statusOf(busy) === "running", "turn");
  await act(busy, "sendMessage", "later", [{ kind: "staged", name: "notes.txt", upload: await upload(busy, text), size: text.length }, { kind: "staged", name: "dot.png", upload: await upload(busy, PNG), size: PNG.length }], false, [], true);
  const [queued] = b.backend.getQueue(busy).items;
  expect(queued!.attachments).toHaveLength(2);
  await act(busy, "updateQueuedMessage", queued!.id, { editor: "e", text: "even later", attachments: queued!.attachments });
  expect(b.backend.getQueue(busy).items[0]).toMatchObject({ text: "even later", attachments: queued!.attachments });
});

it("starts and forks threads there, always visible, with the choices made here", async () => {
  const { b, y, act, send, start } = await linked();
  b.backend.updateSettings({ hideFromComputers: true });
  const created = await act(b.project.id, "createThread", { prompt: "from afar", workspace: "worktree", permissionMode: "plan", effort: "low" }) as string;
  expect(typeof created).toBe("string");
  expect(b.backend.getThread(created)).toMatchObject({ projectId: b.project.id, workspace: "worktree", permissionMode: "plan", effort: "low" });
  expect(b.backend.desktopView.hidden(created)).toBe(false);
  // What it asks on the dashboard can be answered on the computer it was started from too.
  expect(b.store.getValue(questionSource(created))).toBe(y.state().trustId);
  const secret = await start({ hideFromComputers: true });
  await expect(send(b.project.id, "createThread", [{ prompt: "x", fork: { threadId: secret, seq: 1 } }])).rejects.toThrow(/unavailable/);
  await expect(send(b.project.id, "createThread", [{ prompt: "x", hideFromComputers: true }])).rejects.toThrow();
  // A fork's questions go to who forked it, whoever started the original.
  const local = await start({ hideFromComputers: false });
  const [{ seq }] = forkPoints(b.backend.getEvents(local), "claude");
  const fork = await act(b.project.id, "createThread", { prompt: "another way", fork: { threadId: local, seq } }) as string;
  expect(b.backend.getThread(fork)).toMatchObject({ forkedFrom: { threadId: local } });
  expect([local, fork].map((id) => b.store.getValue(questionSource(id)) ?? null)).toEqual([null, y.state().trustId]);
});

it("goes on with the computer a repository's last thread was started on", async () => {
  const { b, x, act } = await linked();
  vi.spyOn(b.backend, "listProjects").mockReturnValue([{ ...b.project, githubRepo: "Org/Demo" }]);
  await x.poll();
  expect(x.state().lastUsed ?? {}).toEqual({});
  await act(b.project.id, "createThread", { prompt: "from afar" });
  expect(x.state().lastUsed).toEqual({ "org/demo": x.state().device });
});

it("shows what a queue waits for, without that turning away what's done meanwhile", async () => {
  const { b, x, target, start } = await linked();
  const id = await start();
  const read = async () => (await x.ui({ op: "thread", ...target(), request: { kind: "read", id, after: 0 } })).conversation!;
  const { revision } = await read();
  const queue = b.backend.getQueue(id);
  vi.spyOn(b.backend, "getQueue").mockReturnValue({ ...queue, holdingForHandoff: true, waitingForCreator: true });
  expect(await read()).toMatchObject({ revision, queue: { holdingForHandoff: true, waitingForCreator: true } });
});

it("starts nothing once access changed while a thread was being made", async () => {
  const { b } = await linked();
  const owner = new PairedThreads(b.backend, b.store, true);
  let checks = 0;
  const recheck = () => { if (++checks > 1) throw new Error("Access changed."); };
  expect(await owner.handle({ kind: "call", id: b.project.id, operation: randomUUID(), call: "createThread", args: [{ prompt: "x" }] }, recheck))
    .toEqual({ outcome: { state: "failed", error: "Access changed." } });
  expect(b.backend.listThreads()).toEqual([]);
});

it("keeps which names are plain text when a queued message is edited from the other computer", async () => {
  const { b, x, target, hold, act, start } = await linked();
  hold.b = true;
  const id = await start();
  await waitFor(() => b.statusOf(id) === "running", "turn");
  await act(id, "sendMessage", "Use $lint on $HOME", [], false, [13], true);
  const shown = async () => (await x.ui({ op: "thread", ...target(), request: { kind: "read", id, after: 0 } })).conversation!.queue.items[0]!;
  const draft = queueDraft(await shown());
  expect(draft).toEqual({ quote: "", text: "Use $lint on $HOME", plainNames: [13] });
  await act(id, "updateQueuedMessage", (await shown()).id, { editor: "e", text: "Use $lint on $HOME.", plainNames: draft.plainNames });
  expect(b.backend.getQueue(id).items[0]).toMatchObject({ text: "Use $lint on $HOME.", origin: { plainNames: [13] } });
  // One nobody marked has none, rather than all of them.
  await act(id, "sendMessage", "Use $lint", [], false, [], true);
  expect(queueDraft(b.backend.desktopView.queue(b.backend.getQueue(id)).items[1]!).plainNames).toEqual([]);
});

it("lets a view-only computer read what the conversation shows and nothing else", async () => {
  const { b, x, fetch, start, share, target } = await linked(true);
  const id = await start();
  await share("view");
  // Written out, so that opening one more to view is a decision made here too.
  expect(Object.keys(PAIRED_CALLS).filter((call) => pairedRule(call).access === "view").sort()).toEqual([
    "buildQueue", "getChanges", "getFileDiff", "previewAttachment", "readAttachment", "reviewCommits", "reviewFile", "reviewList", "toolImage", "viewedPaths",
  ]);
  // Checked there as well, whatever the asking computer believes.
  const owner = new PairedThreads(b.backend, b.store, false);
  for (const call of Object.keys(PAIRED_CALLS)) {
    const { access } = pairedRule(call);
    const act = { kind: "call" as const, id, operation: randomUUID(), call: call as PairedCall, args: [] };
    if (access === "act") {
      await expect(x.ui({ op: "thread", ...target(), request: act }), call).rejects.toThrow(/view only/i);
      await expect(owner.handle(act, () => {}), call).rejects.toThrow(/view only/i);
    }
    if (access === "read") await expect(fetch(id, call as PairedFetch), call).rejects.toThrow(/view only/i);
  }
  expect(await fetch(id, "getChanges")).toBeTruthy();
  expect(await fetch("slots", "buildQueue")).toMatchObject({ held: [], waiting: [] });
  vi.spyOn(b.backend.sideChats, "get").mockReturnValue([{ question: "q", answer: "a" }] as never);
  vi.spyOn(b.backend, "getBrowser").mockReturnValue({ url: "http://localhost" } as never);
  vi.spyOn(b.backend, "getUsage").mockReturnValue({ claude: { windows: [] } } as never);
  const { conversation } = await x.ui({ op: "thread", ...target(), request: { kind: "read", id, after: 0 } });
  expect(conversation!.page).toMatchObject({ browser: null, sideChat: null });
  // How this computer is set up and what its plan has left are for those who can use them.
  const { autoSettleMerged, cleanUpAfterHours } = b.backend.getSettings();
  expect([conversation!.page!.usage, conversation!.page!.settings]).toEqual([{}, { autoSettleMerged, cleanUpAfterHours }]);
  await share("off");
  await expect(fetch(id, "getChanges")).rejects.toThrow();
  expect(b.backend.getThread(id)!.title).toBe("Work");
});

it("refuses calls that stay with the thread's computer, unknown ones and malformed ones", async () => {
  const { x, target, send, start } = await linked();
  const id = await start();
  const ask = (kind: string, call: string, args: unknown[] = []) =>
    x.ui({ op: "thread", ...target(), request: { kind, id, call, args, ...(kind === "call" && { operation: randomUUID() }) } as never });
  for (const call of Object.keys(PAIRED_CALLS)) {
    const { access } = pairedRule(call);
    if (access === "act" || access === "read" || access === "view") continue;
    await expect(ask("fetch", call), call).rejects.toThrow();
    await expect(ask("call", call), call).rejects.toThrow();
  }
  // A newer version can ask for more than this one knows.
  const mismatch = /couldn't read this request\. Check that both run the same version/;
  for (const call of ["constructor", "__proto__", "toString", "nope"]) await expect(ask("call", call), call).rejects.toThrow(mismatch);
  await expect(ask("call", "renameThread", ["New", "extra"])).rejects.toThrow(mismatch);
  await expect(ask("call", "sendMessage", ["x".repeat(200_001)])).rejects.toThrow("That's too long for a linked computer.");
  // A list of one name reads as that name where it's looked up, but passes by the checks for that call.
  for (const call of Object.keys(PAIRED_CALLS)) for (const kind of ["fetch", "call"]) await expect(ask(kind, [call] as never), call).rejects.toThrow(mismatch);
  // What changes something isn't taken as a read, which may be sent again.
  await expect(ask("fetch", "deleteThread", [true])).rejects.toThrow();
  await expect(ask("call", "getChanges")).rejects.toThrow();
  await expect(send(id, "setPermissionMode", ["everything"])).rejects.toThrow();
  await expect(send(id, "sendMessage", ["hi", [{ kind: "file", name: "passwd", path: "/etc/passwd", size: 1 }]])).rejects.toThrow();
  await expect(send(id, "removeDiskWorktree", ["/tmp"])).rejects.toThrow(/isn't this thread's worktree/);
});

it("gives and changes nothing of a hidden thread by any call", async () => {
  const { b, fetch, send, start } = await linked();
  const secret = await start({ hideFromComputers: true, title: "Sentinel heron" });
  const kept = JSON.stringify(b.backend.getThread(secret));
  const unthreaded = new Set(["createThread", "startUpload", "uploadChunk", "cancelUpload"]);
  const ARGS: Record<string, unknown[]> = {
    dashboardReply:[{target:{version:"x"},text:"hi"}], dashboardDescription:[{threadId:secret,ref:"a/b#1",revision:"x"}],
    answerDashboardItem:["i",{choice:"a",revision:1}],resendDashboardAnswer:["a"],dismissDashboardItem:["i"],organizeOutcome:["i",1,"save"],reopenDashboardItem:["i"],startDashboardItem:["i",1],
    sendMessage: ["hi"], resendMessage: ["u"], toolImage: ["f"], readAttachment: ["p"], previewAttachment: ["p"], previewLocalImage: ["a.png"], previewLocalFile: ["file:///a.md"],
    updateQueuedMessage: ["m", { editor: "e" }], removeQueuedMessage: ["m"], reorderQueue: [[]], sendQueuedMessage: ["m", "now"], interruptThread: [false], stopTask: ["t"], backgroundTask: ["t"],
    setPermissionMode: ["plan"], setEffort: ["low"], setModel: ["m"], previewProviderSwitch: ["codex"], switchProvider: [{ provider: "codex" }], previewRollback: [1], rollBack: [1, "x"],
    renameThread: ["x"], setAutoSettle: [true], snoozeThread: [5], deleteThread: [true], addLink: ["o/r#1"], removeLink: ["l"], setLinkRole: ["l", "reviewing"], setAutoReview: ["l", true],
    setConflictResolution: ["l", true], removeDiskWorktree: ["/w"], openThreadIn: ["finder"], getFileDiff: ["uncommitted", "a", false], reviewList: ["s"], reviewFile: [{ source: "s", path: "a" }],
    setViewed: ["k", null], commitAndPr: [{ commitMessage: "", title: "", body: "", draft: false }], askSideChat: ["q"], navigateBrowser: [{ kind: "reload" }], setBrowserViewport: ["fit"], spokenBrief: [1],
  };
  for (const call of Object.keys(PAIRED_CALLS)) {
    const { access, where } = pairedRule(call);
    if (where === "none" || unthreaded.has(call) || !["act", "read", "view"].includes(String(access))) continue;
    const args = ARGS[call] ?? [];
    await expect(access === "act" ? send(secret, call as PairedCall, args) : fetch(secret, call as PairedFetch, ...args), call).rejects.toThrow("Thread unavailable on the owning computer.");
  }
  expect(JSON.stringify(b.backend.getThread(secret))).toBe(kept);
});

it("keeps a hidden thread's files out of previews asked for through another", async () => {
  const { b, fetch, send, start } = await linked();
  const real = b.backend.getThread.bind(b.backend);
  const id = await start();
  const secret = await start({ hideFromComputers: true, workspace: "worktree", attachments: [{ kind: "upload", name: "plan.png", mediaType: "image/png", data: PNG.toString("base64") }, { kind: "upload", name: "notes.md", mediaType: "", data: Buffer.from("secret heron").toString("base64") }] });
  // Links name real paths; the temporary folder sits behind a symlink on macOS.
  const [worktreePath, repo] = [realpathSync(b.backend.getThread(secret)!.worktreePath!), realpathSync(b.repo)];
  writeFileSync(join(worktreePath, "plan.md"), "secret heron");
  writeFileSync(join(worktreePath, "plan.png"), PNG);
  writeFileSync(join(b.repo, "open.md"), "for all");
  await expect(fetch(id, "previewLocalFile", `file://${worktreePath}/plan.md`)).rejects.toThrow(/isn't shared/);
  // macOS opens a file by other spellings of its path too.
  for (const spelling of [worktreePath.toUpperCase(), `/System/Volumes/Data${worktreePath}`])
    await expect(fetch(id, "previewLocalFile", `file://${spelling}/plan.md`), spelling).rejects.toThrow(process.platform === "darwin" ? /isn't shared/ : undefined);
  // Nor in the thread's browser, however the address is spelled.
  const browse = vi.spyOn(b.backend, "navigateBrowser").mockResolvedValue(undefined as never);
  for (const url of [`file://${worktreePath}/plan.html`, ` FILE://localhost${worktreePath}/x/../plan.html?a#b`, `fi\nle:${worktreePath}/plan.html`])
    await expect(send(id, "navigateBrowser", [{ kind: "url", url }]), url).rejects.toThrow(/isn't shared/);
  // Nor one whose path can't be told: on another host, or with a slash that isn't one.
  for (const url of [`file://elsewhere${repo}/open.html`, `file://${repo}%2fopen.html`])
    await expect(send(id, "navigateBrowser", [{ kind: "url", url }]), url).rejects.toThrow(/can't be opened from another computer/);
  expect(browse).not.toHaveBeenCalled();
  for (const url of [`file://${repo}/open.html#top`, "http://localhost:5173/"]) await send(id, "navigateBrowser", [{ kind: "url", url }]);
  expect(browse.mock.calls.map(([, to]) => to)).toMatchObject([{ url: `file://${repo}/open.html#top` }, { url: "http://localhost:5173/" }]);
  // One without a worktree has the folder it runs in to itself, unless it's a project's.
  const alone = await start({ hideFromComputers: true, projectId: NO_PROJECT });
  const cwd = realpathSync(b.backend.getThread(alone)!.cwd);
  writeFileSync(join(cwd, "notes.md"), "secret heron");
  await expect(fetch(id, "previewLocalFile", `file://${cwd}/notes.md`)).rejects.toThrow(/isn't shared/);
  await start({ hideFromComputers: true });
  await expect(fetch(id, "previewLocalImage", `${worktreePath}/plan.png`)).rejects.toThrow(/isn't shared/);
  // By the ways an image can be named without its whole path, too.
  vi.stubEnv("HOME", join(worktreePath, ".."));
  try {
    await expect(fetch(id, "previewLocalImage", `~/${basename(worktreePath)}/plan.png`)).rejects.toThrow(/isn't shared/);
  } finally {
    vi.unstubAllEnvs();
  }
  const seen = vi.spyOn(b.backend, "getThread").mockImplementation((asked) => { const thread = real(asked); return asked === id && thread ? { ...thread, cwd: join(worktreePath, "..") } : thread; });
  await expect(fetch(id, "previewLocalImage", `${basename(worktreePath)}/plan.png`)).rejects.toThrow(/isn't shared/);
  seen.mockRestore();
  // Nor as an image in an HTML file, which is named by its URL.
  await expect(fetch(id, "previewLocalImage", { linked: `file://${worktreePath}/plan.png` } as never)).rejects.toThrow(/isn't shared/);
  writeFileSync(join(repo, "open.png"), PNG);
  expect(await fetch(id, "previewLocalImage", { linked: `file://${repo}/open.png` } as never)).toMatch(/^data:image\/png/);
  // What was attached to it is kept by its id.
  const attached = b.backend.getEvents(secret).flatMap(({ event }) => (event.kind === "user" ? event.attachments ?? [] : [])) as { kind: string; path?: string }[];
  const kept = attached.find((a) => a.kind === "file")!.path!;
  expect(kept).toContain(secret);
  await expect(fetch(id, "previewLocalFile", `file://${kept}`)).rejects.toThrow(/isn't shared/);
  expect(await fetch(id, "previewLocalFile", `file://${repo}/open.md`)).toMatchObject({ text: "for all" });
  // Its worktree can stay once it's deleted, with nothing left to say whose it was. One of a thread that's shared can be read.
  const open = await start({ workspace: "worktree" });
  const theirs = realpathSync(b.backend.getThread(open)!.worktreePath!);
  writeFileSync(join(theirs, "plan.md"), "for all");
  await b.backend.deleteThread(secret, false);
  expect(b.backend.getThread(secret)).toBeUndefined();
  await expect(fetch(id, "previewLocalFile", `file://${worktreePath}/plan.md`)).rejects.toThrow(/isn't shared/);
  expect(await fetch(id, "previewLocalFile", `file://${theirs}/plan.md`)).toMatchObject({ text: "for all" });
});

it("names no hidden thread in why something can't be done, or in the side chat and queue", async () => {
  const { b, hold, fetch, send, act, start } = await linked();
  const id = await start({ prompt: "one" });
  const secret = await start({ hideFromComputers: true, title: "Sentinel heron" });
  await act(id, "sendMessage", "two");
  await waitFor(() => b.results(id).length >= 2 && b.statusOf(id) === "idle", "second turn");
  await b.backend.turnsRecorded();
  const [point] = rollbackPoints(b.backend.getEvents(id), "claude");
  b.backend.sendMessage(secret, "work");
  await waitFor(() => b.results(secret).length >= 2 && b.statusOf(secret) === "idle", "hidden turn");
  await b.backend.turnsRecorded();
  const preview = await fetch(id, "previewRollback", point!.seq) as RollbackPreview;
  expect(preview.blocked).toMatch(/^Another thread has worked in this folder/);
  vi.spyOn(b.backend, "renameThread").mockRejectedValueOnce(new Error(`${secret} is busy.`));
  await expect(send(id, "renameThread", ["x"])).rejects.toThrow("About a thread hidden from this computer.");

  const quote = replyBlock({ threadId: secret, seq: 1, title: "Sentinel heron", author: "Claude", sent: "Today", text: "Sentinel heron" });
  vi.spyOn(b.backend.sideChats, "get").mockReturnValue([{ question: `${quote}\n\nWhy?`, answer: `${quote}\n\nBecause.`, error: `${secret} (Sentinel heron) is busy.` }] as never);
  expect(JSON.stringify(await fetch(id, "sideChat"))).not.toContain("heron");

  hold.b = true;
  const busy = await start();
  await waitFor(() => b.statusOf(busy) === "running", "turn");
  b.backend.sendMessage(busy, `${quote}\n\nDo that.`);
  expect(JSON.stringify(await act(busy, "pauseQueue"))).not.toContain("heron");
  // Saving the text as it was shown there would drop the quote.
  const [item] = b.backend.getQueue(busy).items;
  await expect(send(busy, "updateQueuedMessage", [item!.id, { editor: "e", text: "Do this." }])).rejects.toThrow(/isn't shown on linked computers/);
  expect(b.backend.getQueue(busy).items[0]!.text).toBe(item!.text);
  expect(item!.text).toContain("heron");
});

it("answers nothing about a thread hidden while it was working on it", async () => {
  const { b, x, target, fetch, start } = await linked();
  const id = await start();
  const hide = <A extends unknown[], R>(real: (...args: A) => Promise<R>) => async (...args: A) => {
    const value = await real(...args);
    b.backend.setHideFromComputers(id, true);
    return value;
  };
  vi.spyOn(b.backend, "getChanges").mockImplementationOnce(hide(b.backend.getChanges.bind(b.backend)));
  await expect(fetch(id, "getChanges")).rejects.toThrow("Thread unavailable on the owning computer.");
  b.backend.setHideFromComputers(id, false);
  vi.spyOn(b.backend, "getBrowser").mockImplementationOnce(hide(async (thread: string) => b.backend.getBrowser(thread)) as never);
  expect(await x.ui({ op: "thread", ...target(), request: { kind: "read", id, after: 0 } })).toEqual({ missingThread: true });
  // One deleted meanwhile is gone, rather than an error.
  b.backend.setHideFromComputers(id, false);
  const brief = await start();
  vi.spyOn(b.backend, "getBrowser").mockImplementationOnce((async () => (await b.backend.deleteThread(brief, false), null)) as never);
  expect(await x.ui({ op: "thread", ...target(), request: { kind: "read", id: brief, after: 0 } })).toEqual({ missingThread: true });
  // Nor why something failed, which can say what's in it.
  b.backend.setHideFromComputers(id, false);
  vi.spyOn(b.backend, "getChanges").mockImplementationOnce(async () => {
    b.backend.setHideFromComputers(id, true);
    throw new Error("The hook says: secret heron");
  });
  await expect(fetch(id, "getChanges")).rejects.toThrow("Thread unavailable on the owning computer.");
  // How an earlier call went isn't told either.
  b.backend.setHideFromComputers(id, false);
  const owner = new PairedThreads(b.backend, b.store, true);
  const operation = randomUUID();
  await owner.handle({ kind: "call", id, operation, call: "renameThread", args: ["Heron"] }, () => {});
  b.backend.setHideFromComputers(id, true);
  await expect(owner.handle({ kind: "outcome", id, operation }, () => {})).rejects.toThrow(/unavailable/);
});

it("takes arguments too long for a request ahead in pieces", async () => {
  const { b, x, target, start, upload } = await linked();
  const id = await start();
  const text = "é".repeat(PAIRED_CHUNK_BYTES);
  const viewed = vi.spyOn(b.backend, "setViewed").mockResolvedValue(undefined as never);
  const call = async (id: string, ahead: string) => x.ui({ op: "thread", ...target(), request: { kind: "call", id, operation: randomUUID(), call: "setViewed", args: [], upload: ahead } });
  await call(id, await upload(id, Buffer.from(JSON.stringify(["k", text]))));
  expect(viewed.mock.calls[0]!.slice(0, 3)).toEqual([id, "k", text]);
  await expect(call(id, await upload(id, Buffer.from(JSON.stringify([4]))))).rejects.toThrow(/couldn't read this request/);
  await expect(call(id, await upload(id, Buffer.from("[")))).rejects.toThrow(/couldn't read this request/);
  await expect(call(id, randomUUID())).rejects.toThrow(/didn't all arrive/);
  // One that's too much to read is dropped unread.
  const read = vi.spyOn(b.backend, "readUpload");
  await call(id, await upload(id, Buffer.from(JSON.stringify(["k", null]))));
  expect(read).toHaveBeenCalledWith(expect.any(String), PAIRED_ARGUMENTS_BYTES);
  read.mockRestore();
  const kept = await upload(id, Buffer.from("[1]"));
  expect([b.backend.readUpload(kept, 2), b.backend.readUpload(kept, 3)?.toString()]).toEqual([null, "[1]"]);
  // What came ahead is only read once.
  await expect(call(id, kept)).rejects.toThrow(/couldn't read this request/);
  expect(b.backend.readUpload(kept)).toBeNull();
});

it("limits what it starts, removes and downloads to what linked computers may have", async () => {
  const { b, fetch, send, start } = await linked();
  const id = await start();
  await expect(send(NO_PROJECT, "createThread", [{ prompt: "x", workspace: "worktree" }])).rejects.toThrow(/Choose a project/);
  vi.spyOn(b.backend.desktopView, "hidden").mockImplementation((it) => it === "private");
  await expect(send("private", "createThread", [{ prompt: "x" }])).rejects.toThrow(/Project unavailable/);
  const templates = vi.spyOn(b.backend.handlers!, "listTemplates").mockReturnValue([{ name: "Secret", projectId: "private" }, { name: "Everywhere", projectId: null }] as never);
  expect(await fetch("private", "listTemplates").catch(() => [])).not.toContainEqual(expect.objectContaining({ name: "Secret" }));
  templates.mockRestore();
  expect(await fetch(id, "getStorage")).toMatchObject({ threads: [expect.anything()] });
  const get = b.backend.getThread.bind(b.backend);
  const thread = vi.spyOn(b.backend, "getThread").mockImplementation((it) => ({ ...get(it)!, assistant: true }));
  await expect(send(id, "deleteThread", [false])).rejects.toThrow(/assistant can only be removed/);
  thread.mockRestore();
  expect(b.backend.getThread(id)).toBeTruthy();
  vi.spyOn(b.backend.handlers!, "readAttachment").mockResolvedValue("A".repeat((PAIRED_DOWNLOAD_BYTES * 4) / 3 + 8) as never);
  await expect(fetch(id, "readAttachment", "big.bin")).rejects.toThrow(/too big/);
});

it("shares only the settings the page needs, and the project's own templates", async () => {
  const { b, fetch } = await linked();
  const other = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "x" });
  const base = { kind: "template" as const, text: "Do it", workspace: null, permissionMode: null, model: null, effort: null };
  b.backend.createTemplate({ ...base, name: "Everywhere", projectId: null });
  b.backend.createTemplate({ ...base, name: "Here", projectId: b.project.id });
  const settings = await fetch(b.project.id, "getSettings") as Settings;
  // What the page says a thread there may do goes by them too.
  const { providers, bypassAsks } = b.backend.getSettings();
  expect(settings).toMatchObject({ providers, bypassAsks });
  expect(settings).not.toHaveProperty("voiceVocabulary");
  expect(settings).not.toHaveProperty("hideFromComputers");
  const names = async (about: string) => (await fetch(about, "listTemplates") as { name: string }[]).map((t) => t.name).sort();
  expect(await names(b.project.id)).toEqual(["Everywhere", "Here"]);
  expect(await names(other.id)).toEqual(["Everywhere"]);
});

it("tells nothing of its accounts, and gives each thread the usage it goes by", async () => {
  const { b, target, x, fetch, send, act, start } = await linked();
  await b.backend.updateSettings({ providers: ["claude", "codex"], usageStopPercent: 80 });
  const spare = b.backend.addAccount("claude", "Heron");
  const work = b.backend.addAccount("claude", "Heron two");
  for (const key of [spare, work]) {
    await b.backend.checkAccount(key);
    b.backend.updateAccount(key, { automatic: true });
  }
  const used = (weekly: number, resets: number) => ({ windows: [{ id: "seven_day", utilization: weekly, resetsAt: Date.now() + resets * 3600_000, status: "allowed" }] });
  const report = (key: string, weekly: number, resets: number) => b.backend["recordPlanUsage"](key as never, used(weekly, resets) as never, true);
  // Its turn reports some of its own.
  const id = await start({ account: work });
  report("claude", 0.9, 9);
  report(spare, 0.3, 5);
  report(work, 0.6, 7);
  const weekly = (usage: unknown) => Object.entries(usage as Record<string, { windows: { id: string; utilization: number }[] }>).map(([key, { windows }]) => [key, windows.find((w) => w.id === "seven_day")?.utilization]);
  const read = await x.ui({ op: "thread", ...target(), request: { kind: "read", id, after: 0 } });
  expect(weekly(read.conversation!.page!.usage)).toEqual([["claude", 0.6]]);
  // A new thread would go to one that isn't stopped, and with all of them stopped, to the first that starts again.
  expect(weekly(await fetch(b.project.id, "getUsage"))).toEqual([["claude", 0.3]]);
  report(spare, 0.95, 5);
  report(work, 0.85, 3);
  expect(weekly(await fetch(b.project.id, "getUsage"))).toEqual([["claude", 0.85]]);
  const settings = await fetch(b.project.id, "getSettings");
  const preview = await fetch(id, "previewProviderSwitch", "codex");
  expect(b.backend.previewProviderSwitch(id, "codex")).toHaveProperty("account", "codex");
  expect(preview).not.toHaveProperty("account");
  // Why something can't be done says which provider it is.
  b.backend.updateAccount(work, { off: true });
  await expect(send(id, "sendMessage", ["go on"])).rejects.toThrow(/^The Claude Code account this uses is turned off\./);
  // Commit & PR answers why nothing was written for it.
  writeFileSync(join(b.repo, "fern.txt"), "green\n");
  for (const args of [["switch", "-q", "-c", "fern"], ["remote", "add", "origin", "https://github.com/o/r.git"], ["update-ref", "refs/remotes/origin/main", "HEAD"], ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]])
    execFileSync("git", ["-C", b.repo, ...args]);
  Object.assign(b.backend["github"], { branchPr: async () => null, createPr: async () => { throw new Error("unused"); } });
  Object.assign(b.backend["titler"], { complete: async () => { throw new Error("unused"); } });
  expect((await b.backend.draftCommitPr(id)).note).toContain("Heron two");
  const draft = await act(id, "draftCommitPr");
  expect(draft).toMatchObject({ note: expect.stringMatching(/thread's title\. The Claude Code account this uses is turned off\./) });
  // Nor how many it has, when a new thread has none to go to.
  const refused = await act(b.project.id, "createThread", { prompt: "x", provider: "claude", model: b.backend.getThread(id)!.model }).then(() => "", (e: Error) => e.message);
  expect(refused).toMatch(/^Claude Code is stopped, as Settings on the computer it runs on say to at 80%/);
  const after = await x.ui({ op: "thread", ...target(), request: { kind: "read", id, after: 0 } });
  expect(JSON.stringify([read, settings, preview, draft, refused, after, x.state().directory])).not.toMatch(/Heron|claude:/);
});

it.each([
  ["the connection hung up", new Error("socket hang up")],
  ["an open connection lost its route", new TypeError("fetch failed", { cause: Object.assign(new Error("read EHOSTUNREACH"), { code: "EHOSTUNREACH", syscall: "read" }) })],
])("does a call once, and finds out how it went when the answer was lost (%s)", async (_, lost) => {
  const { b, x, y, fetch, send, start, target } = await linked();
  const id = await start();
  x.callRetryMs = 1;
  const add = vi.spyOn(b.backend, "renameThread");
  const wire = x.transport;
  let drop = 1;
  x.transport = async (...args) => {
    const answer = await wire(...args);
    if (drop-- > 0) throw lost;
    return answer;
  };
  const operation = randomUUID();
  expect((await send(id, "renameThread", ["Once"], operation)).outcome).toEqual({ state: "done" });
  expect(add).toHaveBeenCalledTimes(1);
  await expect(x.ui({ op: "thread", ...target(), request: { kind: "call", id, operation, call: "renameThread", args: ["Twice"] } })).rejects.toThrow(/Already attempted/);
  expect(b.backend.getThread(id)!.title).toBe("Once");
  expect(y.state().online).toBe(true);
  // The same request can arrive again by another route. A read is answered again, and nothing else is done again.
  x.transport = async (...args) => (await wire(...args), wire(...args));
  expect(await fetch(id, "getChanges")).toBeTruthy();
  expect(await fetch("slots", "buildQueue")).toMatchObject({ held: [], waiting: [] });
  await send(id, "renameThread", ["Thrice"]);
  expect(add.mock.calls.map(([, title]) => title)).toEqual(["Once", "Thrice"]);
  // How it went is only told about the thread it was for.
  const owner = new PairedThreads(b.backend, b.store, true);
  const other = await start();
  const mine = randomUUID();
  await owner.handle({ kind: "call", id, operation: mine, call: "renameThread", args: ["Mine"] }, () => {});
  await expect(owner.handle({ kind: "outcome", id: other, operation: mine }, () => {})).rejects.toThrow(/Already attempted/);
  // It's still known after another call.
  await owner.handle({ kind: "call", id, operation: randomUUID(), call: "renameThread", args: ["Next"] }, () => {});
  expect(await owner.handle({ kind: "outcome", id, operation: mine }, () => {})).toEqual({ outcome: { state: "done" } });
});

it("says again that a call never arrived when that answer was lost too", async () => {
  const { b, start } = await linked();
  const id = await start();
  const owner = new PairedThreads(b.backend, b.store, true);
  const operation = randomUUID();
  for (let i = 0; i < 2; i++) expect(await owner.handle({ kind: "outcome", id, operation }, () => {})).toEqual({ outcome: { state: "unknown" } });
  await expect(owner.handle({ kind: "call", id, operation, call: "renameThread", args: ["Late"] }, () => {})).rejects.toThrow(/Already attempted/);
  expect(b.backend.getThread(id)!.title).toBe("Work");
});

it("says a call that never arrived can be tried again, and never takes it late", async () => {
  const { b, x, send, start } = await linked();
  const id = await start();
  x.callRetryMs = 1;
  const wire = x.transport;
  let late: Parameters<typeof wire> | undefined;
  x.transport = (...args) => {
    if (late) return wire(...args);
    late = args;
    return Promise.reject(new Error("socket hang up"));
  };
  await expect(send(id, "renameThread", ["Late"])).rejects.toThrow(/didn't get this/);
  await wire(...late!).catch(() => {});
  expect(b.backend.getThread(id)!.title).toBe("Work");
});

it("follows a call that takes long to its end, and does it once", async () => {
  const { b, y, send, start } = await linked();
  const id = await start();
  const [peer] = (y as unknown as { peers: Map<string, { host: { answerWithin: number } }> }).peers.values();
  peer!.host.answerWithin = 5;
  const real = b.backend.renameThread.bind(b.backend);
  const rename = vi.spyOn(b.backend, "renameThread").mockImplementation(async (...args) => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return real(...args);
  });
  expect((await send(id, "renameThread", ["Slow"])).outcome).toEqual({ state: "done" });
  expect(rename).toHaveBeenCalledTimes(1);
  expect(b.backend.getThread(id)!.title).toBe("Slow");
});

it("doesn't claim to know how a call went when the thread's computer restarted meanwhile", async () => {
  const { x, y, send, start } = await linked();
  const id = await start();
  x.callRetryMs = 1;
  x.callPatienceMs = 50;
  const wire = x.transport;
  let first = true;
  x.transport = async (...args) => {
    const answer = await wire(...args);
    if (!first) return answer;
    first = false;
    (y as unknown as { boot: string }).boot = randomUUID();
    throw new Error("socket hang up");
  };
  expect(await send(id, "renameThread", ["Restarted"])).toEqual({ unconfirmed: true });
});

it("carries a whole piece of a file over the local network", async () => {
  const { act, start, b } = await linked(false, true);
  const id = await start();
  const data = Buffer.alloc(PAIRED_CHUNK_BYTES, 9);
  const upload = await act(id, "startUpload", data.length) as string;
  await act(id, "uploadChunk", upload, 0, data.toString("base64"));
  expect(b.backend.readUpload(upload)!.equals(data)).toBe(true);
});

it("doesn't claim to know how a call went once contact is gone", async () => {
  const { x, send, start } = await linked();
  const id = await start();
  x.callRetryMs = 1;
  x.callPatienceMs = 5;
  x.transport = () => Promise.reject(new Error("socket hang up"));
  expect(await send(id, "sendMessage", ["hi"])).toEqual({ unconfirmed: true });
});

it("asks a computer without these calls for nothing", async () => {
  const { x, fetch, act, start } = await linked();
  const id = await start();
  const peers = (x as unknown as { peers: Map<string, { features: string[] }> }).peers;
  for (const p of peers.values()) p.features = p.features.filter((f) => f !== PAIRED_CALLS_FEATURE);
  await expect(fetch(id, "getChanges")).rejects.toThrow(/Update Nimis/);
  await expect(act(id, "renameThread", "x")).rejects.toThrow(/Update Nimis/);
});

it("asks and closes the side chat there", async () => {
  const { b, act, fetch, start } = await linked();
  const id = await start();
  await act(id, "askSideChat", "what is this?");
  await waitFor(() => !!b.backend.sideChats.get(id)[0]?.answer, "answer");
  expect(await fetch(id, "sideChat") as SideExchange[]).toMatchObject([{ question: "what is this?", answer: expect.any(String) }]);
  await act(id, "closeSideChat");
  expect(await fetch(id, "sideChat")).toEqual([]);
});

/** How many things a call takes, whether or not they can be left out. */
type Count<T extends unknown[]> = Required<T>["length"];
type Rest<T extends unknown[]> = Required<T> extends [unknown, ...infer R] ? R : [];
/** What travels: all but the thread it's about. */
type Sent<K extends keyof typeof ARGS> = (typeof PAIRED_CALLS)[K] extends `${string} part` | "act none" ? Parameters<NimisApi[K]> : Rest<Parameters<NimisApi[K]>>;
type Uneven = { [K in keyof typeof ARGS]: Count<z.output<(typeof ARGS)[K]>> extends Count<Sent<K>> ? never : K }[keyof typeof ARGS];

it("takes as much as each call does, or a parameter added later would be refused there", () => {
  // Checked by the compiler. A new thread's project comes in its input, and what else a new session takes is for assistants' own pages.
  const uneven: Record<Uneven, true> = { createThread: true, startNewSession: true, dashboardDescription: true };
  expect(uneven).toBeTruthy();
});

it("keeps build actions on the destination and out of hidden requests", async () => {
  const { b, fetch, act, send, start } = await linked();
  const hidden = await start({ hideFromComputers: true });
  const id = await start();
  const other = await start();
  const change = (action: unknown) => act("slots", "controlBuild", action);
  await change({ action: "capacity", limit: 1 });
  const { slotId: secret } = await b.backend.requestSlot(hidden, "private build", "port");
  const privateId = await start({ hideFromComputers: true });
  const privateRequest = b.backend.requestSlot(privateId, "private request", null).catch(() => null);
  const first = b.backend.requestSlot(id, "first", "port");
  const second = b.backend.requestSlot(other, "second", null).catch(() => null);
  const [privateSlot, one, two] = b.backend.buildQueue().waiting.map(r => r.slotId);
  const shown = await fetch("slots", "buildQueue");
  expect(shown).toMatchObject({ held: [], waiting: [{ position: 1, reason: '"port" is in use' }, { position: 2, reason: "waiting for capacity" }] });
  for (const value of [secret, hidden, "private build"]) expect(JSON.stringify(shown)).not.toContain(value);
  await expect(send("slots", "controlBuild", [{ action: "release", slotId: secret }])).rejects.toThrow(/changed/);
  await expect(send("slots", "controlBuild", [{ action: "capacity", limit: 0 }])).rejects.toThrow();
  await change({ action: "move", slotId: two, target: one });
  expect(b.backend.buildQueue().waiting[0].slotId).toBe(two);
  expect(b.backend.buildQueue().waiting.find(w => w.slotId === privateSlot)?.priority).toBe("Interactive");
  b.backend.slots.withdrawWaiting(privateId);
  await privateRequest;
  await change({ action: "next", slotId: one });
  await change({ action: "pause", slotId: one, enabled: true });
  await change({ action: "boost", slotId: one, enabled: true });
  expect(b.backend.buildQueue().waiting[0]).toMatchObject({ slotId: one, paused: true, boostedUntil: expect.any(Number) });
  await change({ action: "withdraw", slotId: two });
  expect(await second).toBeNull();
  await change({ action: "drain", enabled: true });
  await b.backend.controlBuild({ action: "release", slotId: secret });
  await change({ action: "pause", slotId: one, enabled: false });
  expect(b.backend.buildQueue().held).toHaveLength(0);
  await change({ action: "drain", enabled: false });
  expect((await first).granted).toBe(true);
  await expect(change({ action: "withdraw", slotId: one })).rejects.toThrow(/changed/);
  const quote = replyBlock({ threadId: hidden, seq: 1, title: "Secret", author: "Claude", sent: "Today", text: "x".repeat(2600) + "hidden tail" }, true);
  vi.spyOn(b.backend["slotRuns"], "commands").mockReturnValue([{ toolId: "tool", command: "test", output: quote }]);
  expect(b.backend.buildQueue().held[0].commands?.[0].output).toContain("hidden tail");
  expect(JSON.stringify(await fetch("slots", "buildQueue"))).not.toContain("hidden tail");
  await change({ action: "release", slotId: one });
});

it.each(["desktop", "phone"])("reviews only visible pending proposals on their owner via linked %s", async client => {
  const { a, b, x, start, hold, remote, target } = await linked();
  hold.b = true;
  const id = await start();
  await waitFor(() => remote.has(id), "owner session");
  const assistant = await b.backend.createAssistant({ permissionMode: "auto" });
  await x.poll();
  const address = target();
  type Human = Extract<import("@shared/desktop").DesktopAction, { op: "human" }>;
  let send = (action: Human) => x.ui(action);
  if (client === "phone") {
    const host = new RemoteAccess({
      store: a.store, serveApp: (_req, res) => res.end(), onChange: () => {},
      proposal: key => a.backend.remoteProposal(key), approvalThread: key => a.backend.approvalThread(key),
    });
    onTestFinished(() => host.stop());
    await host.start(createHandlers(a.backend, {} as never) as unknown as CallTable);
    const port = await freePort();
    await host.update({ enabled: true, port });
    const phone = { base: `http://127.0.0.1:${port}` };
    const cookie = (await pair(phone, host.startPairing().pairing!.code)).headers.get("set-cookie")!.split(";")[0];
    send = async action => {
      const response = await call(phone, "desktop", [action], cookie);
      const body = await response.json() as DesktopResponse & { error?: string };
      if (!response.ok) throw new Error(body.error);
      return body;
    };
  }
  const decide = (method: Human["method"], ...args: unknown[]) => send({ op: "human", ...address, method, args });
  const ask = remote.get(id)!.nimis;
  const pending = ask.call("propose_assistant_settings", { primaryId: assistant.id, change: { action: "add", text: "Proposed" } });
  const key = b.backend.pendingApprovals()[0].id;
  await expect(decide("approveAssistantSettings", key, "early")).rejects.toThrow();
  await expect(decide("reviewAssistantSettings", key)).resolves.toMatchObject({ assistantReview: { draft: "Proposed" } });
  await decide("approveAssistantSettings", key, "Edited");
  expect((await pending).isError).toBeFalsy();
  expect(b.backend.getAssistantPreferences(assistant.projectId).items).toEqual(["Edited"]);
  await expect(decide("approveAssistantSettings", key, "duplicate")).rejects.toThrow();

  const browser = ask.call("propose_assistant_settings", { primaryId: assistant.id, change: { action: "profile", field: "browserProfile", value: "off" } });
  const profile = b.backend.pendingApprovals()[0].id;
  await expect(decide("reviewAssistantSettings", profile)).rejects.toThrow(/browser profile/);
  b.backend.reviewAssistantSettings(profile);
  await expect(decide("approveAssistantSettings", profile, "off")).rejects.toThrow(/browser profile/);
  await decide("cancelAssistantSettings", profile);
  expect((await browser).isError).toBe(true);

  const role = { projectId: b.project.id, name: "Audit", text: "Proposed" };
  const creation = ask.call("propose_worker_role", { role });
  const card = b.backend.pendingApprovals()[0];
  const data = (await decide("reviewWorkerRole", card.id)).roleReview!;
  expect(data.projects.map(p => p.id)).toEqual([b.project.id]);
  expect(data.providers).toEqual(b.backend.getSettings().providers);
  await decide("approveWorkerRole", card.id, { ...card.roleProposal!.draft, text: "Edited" });
  expect((await creation).isError).toBeFalsy();
  expect(a.backend.listTemplates()).toHaveLength(0);
  const [saved] = b.backend.listTemplates();
  expect(saved.text).toBe("Edited");
  const replace = ask.call("propose_worker_role", { role: { ...role, replaceRoleId: saved.id } });
  const next = b.backend.pendingApprovals()[0];
  expect((await decide("reviewWorkerRole", next.id)).roleReview?.previous).toEqual(saved);
  b.backend.updateTemplate(saved.id, { text: "Changed" });
  await expect(decide("approveWorkerRole", next.id, next.roleProposal!.draft)).rejects.toThrow(/changed/);
  await decide("resolveApproval", next.id, false);
  expect((await replace).isError).toBe(true);

  const secret = await start({ hideFromComputers: true });
  await waitFor(() => remote.has(secret), "hidden session");
  const hidden = remote.get(secret)!.nimis.call("propose_worker_role", { role });
  const privateCard = b.backend.pendingApprovals()[0];
  await expect(decide("reviewWorkerRole", privateCard.id)).rejects.toThrow();
  await expect(decide("approveWorkerRole", privateCard.id, privateCard.roleProposal!.draft)).rejects.toThrow();
  b.backend.resolveApproval(privateCard.id, false);
  await hidden;

  const follow = ask.call("propose_assistant_settings", { primaryId: assistant.id, change: {
    action: "followUp", delivery: "thread", threadId: secret, projectId: b.project.id, workspace: "local", condition: "ready",
    name: "Check", prompt: "Review", when: { kind: "idle" },
  } });
  const watch = b.backend.pendingApprovals()[0].id;
  await expect(decide("reviewAssistantSettings", watch)).rejects.toThrow(/owning computer.*cancel/);
  expect(b.backend.reviewAssistantSettings(watch)).toMatchObject({ action: "followUp" });
  await expect(decide("approveAssistantSettings", watch, "{}")).rejects.toThrow(/owning computer/);
  await decide("cancelAssistantSettings", watch);
  expect((await follow).isError).toBe(true);
});
