import { CodexEvents } from "./codex/events";
import { createHash } from "node:crypto";
import { renameSync } from "node:fs";
import { buildItems } from "../renderer/src/timelineItems";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { groupThreadUpdates, parseThreadNews } from "../renderer/src/parseThreadNews";
import { createHandlers } from "./api";
import { FakeSpeech } from "../sandbox/fakeSpeech";
import { holdNextTurn, makeBackend, waitFor } from "../test/helpers";
import { feedSdk } from "../test/sdkEvents";
import { watchNoteLines } from "@shared/watchNote";
import { rollbackPoints } from "@shared/rollback";
import { isBusy, type Thread, type ThreadEvent } from "@shared/types";
import { addToWatchNote, type WatchNews, watchLine, watchReport, watchNote } from "./watches";
import { ALL, setUp, sleep } from "../test/watching";

it("keeps completion and subsequent CI available for quiet coordination and still delivers actionable news", async () => {
  const t = await setUp();
  const { id } = await t.backend.createAssistant({});
  t.backend.sendUserMessage(id, "Follow the change");
  await waitFor(() => t.idle(id), "assistant ready");
  const runner = t.runners.at(-1)!;
  const send = runner.send.bind(runner);
  const dispatch = vi.spyOn(runner, "send");
  const worker = 'Thread "Search" (worker)';
  const ready = worker + ' finished: "acme/app#1 Ready at abc"';
  const ci = worker + ": its PR acme/app#1 at abc — CI rollup passing.";
  expect(t.backend.pairedWatchNote(id, ready)).toBe(true);
  await waitFor(() => t.idle(id), "first report");
  // Model a provider ending the repeat turn without prose.
  dispatch.mockImplementationOnce((input, uuid) => send({ ...input, text: "silent" }, uuid));
  expect(t.backend.pairedWatchNote(id, ci)).toBe(true);
  await waitFor(() => t.idle(id), "quiet turn");
  expect(t.store.finalReply(id, t.store.lastSuccessfulEnd(id))).toBeFalsy();
  expect(t.notes(id)).toEqual([watchNote([ready]), watchNote([ci])]);
  for (const [input] of dispatch.mock.calls) {
    expect(input.origin).toContain("Verify and act without a preamble. Skip routine or duplicate replies");
  }

  const failure = worker + ' failed: "Build blocked"';
  expect(t.backend.pairedWatchNote(id, failure)).toBe(true);
  await waitFor(() => t.idle(id), "failure delivered");
  expect(dispatch.mock.calls[2][0].origin).toContain("Keep requested updates, findings, blockers, decisions and completion reports");
  expect(dispatch.mock.calls[2][0].text).toContain(failure);
  expect(t.store.finalReply(id, t.store.lastSuccessfulEnd(id))).toBeTruthy();

  // Even a verbatim copy of the update is a direct message when the user sends it.
  t.backend.sendUserMessage(id, watchNote([ci]));
  await waitFor(() => t.idle(id), "direct reply");
  expect(dispatch.mock.calls[3][0].fromUser).toBe(true);
  expect(dispatch.mock.calls[3][0].origin).toBeUndefined();
  expect(t.store.finalReply(id, t.store.lastSuccessfulEnd(id))).toBeTruthy();
});

it.each(["routine", "user queued", "edited", "pause"])("drains adjacent assistant watch bursts together only across an untouched queue (%s)", async scenario => {
  const t = await setUp(60_000);
  const { backend } = t;
  const other = await t.start();
  const { id } = await backend.createAssistant({});
  for (const worker of [t.self, other]) backend.watchThread(id, worker, ALL);
  backend.sendUserMessage(id, "Follow both");
  await waitFor(() => t.idle(id), "assistant");
  const runner = t.runners.at(-1)!;
  const release = holdNextTurn(runner);
  backend.sendUserMessage(id, "Check progress");
  const delivery = backend["watchDelivery"];
  const finished = (worker: string, lastReply: string) => delivery.tellWatchers(worker, { kind: "finished", lastReply });
  finished(t.self, "First");
  delivery["sendWatchNews"](id);
  const [note] = backend.getQueue(id).items;
  expect(note.text).toContain("First");
  finished(other, "Second");
  finished(t.self, "Third");
  if (scenario === "user queued") backend.sendUserMessage(id, "Hold off");
  if (scenario === "edited") backend.updateQueuedMessage(note.id, { editor: "test", text: "Edited by user" });
  if (scenario === "pause") backend.pauseForUser(id);
  release();
  await waitFor(() => t.statusOf(id) === "idle", "turn finished");
  if (scenario === "pause") {
    expect(t.notes(id)).toHaveLength(0);
    backend.resumeQueue(id);
  }
  await waitFor(() => t.idle(id), "queue drained");
  delivery["sendWatchNews"](id);
  await waitFor(() => t.idle(id), "watch reports delivered");
  const inputs = backend.getEvents(id).flatMap(({ event }) => event.kind === "user" ? [event] : []).slice(2);
  if (scenario === "routine") {
    expect(inputs.flatMap(input => input.watchUpdates)).toMatchObject([
      { id: t.self, body: expect.stringContaining("First") },
      { id: other, body: expect.stringContaining("Second") },
      { id: t.self, body: expect.stringContaining("Third") },
    ]);
    expect(inputs).toHaveLength(1);
    expect(t.results(id)).toHaveLength(3);
  } else {
    expect(inputs.map(i => i.text)).toEqual([
      scenario === "edited" ? "Edited by user" : expect.stringContaining("First"),
      ...(scenario === "user queued" ? ["Hold off"] : []),
      expect.stringMatching(/Second[^]*Third/),
    ]);
  }
});

describe("direct turns on watched threads", () => {
  async function watchedWorker(backgroundRuns?: () => Promise<void>, mode?: Thread["permissionMode"], reportsBackground?: () => boolean) {
    const t = await setUp(5, undefined, backgroundRuns, reportsBackground);
    const assistant = (await t.backend.createAssistant({ permissionMode: "auto" })).id;
    const worker = await t.start("hello", mode);
    t.backend.watchThread(assistant, worker, ALL);
    t.backend.watchThread(t.self, worker, ALL);
    const send = (text: string, user: boolean) => user ? t.backend.sendUserMessage(worker, text) : t.backend.sendMessage(worker, text, assistant);
    return { ...t, worker, assistant, send };
  }

  it("keeps a direct steer private while waiting for a delegated background report", async () => {
    const t = await watchedWorker(undefined, undefined, () => false);
    const { worker, assistant } = t;
    t.send("background", false);
    await waitFor(() => t.backend["onlyAwaitingOwnTurn"](worker), "report wait");
    t.send("private steer", true);
    await t.backend.sendQueuedMessage(t.backend.getQueue(worker).items[0].id, "steer");
    await waitFor(() => t.notes(t.self).join("").includes("private steer"), "steered reply");
    // It hears that its assignment is over, and nothing of what was said.
    await waitFor(() => t.notes(assistant).length > 0, "the bare report");
    expect(t.notes(assistant)).toEqual([expect.stringMatching(/\) finished\.\n/)]);
    expect(t.notes(assistant).join("")).not.toMatch(/private|You said/);
  });

  it.each<[string, WatchNews]>([
    ["finished", { kind: "finished", lastReply: "PRIVATE", asks: [{ id: "q", question: "PRIVATE?" }] as never }],
    ["failed", { kind: "failed", error: "PRIVATE" }],
    ["stopped", { kind: "stopped", asks: [{ id: "q", question: "PRIVATE?" }] as never }],
  ])("tells an assistant only how a turn the user wrote into ended (%s)", async (how, news) => {
    const t = await watchedWorker();
    const { worker, assistant } = t;
    const release = holdNextTurn(t.runners[t.runnerThreads.findLastIndex(({ id }) => id === worker)]);
    t.send("the assignment", false);
    t.store.saveLink({ id: "pr", ref: "acme/app#1", threadId: worker, kind: "github-pr", url: null, role: "implementing", source: "agent", title: "PRIVATE title", state: "open", createdAt: 1, updatedAt: 1, dismissed: false } as never);
    t.backend.sendUserMessage(worker, "PRIVATE steer", undefined, false, undefined, true);
    const tell = (n: WatchNews) => t.backend["watchDelivery"].tellWatchers(worker, n);
    expect(tell({ kind: "question", approvalId: "a", question: "PRIVATE?" })).not.toContain(assistant);
    expect(tell(news)).toContain(assistant);
    await waitFor(() => t.notes(assistant).length > 0, "the report");
    expect(t.notes(assistant)[0]).toContain(`) ${how}.\n`);
    expect(t.notes(assistant)[0]).not.toContain("PRIVATE");
    // Other watchers hear it all, as before.
    await waitFor(() => t.notes(t.self).join("").includes("PRIVATE"), "the full report");
    release();
  });

  it("tells an assistant once of a joined assignment, though the session starts another turn by itself", async () => {
    const t = await watchedWorker();
    t.send("the assignment", false);
    t.backend.sendUserMessage(t.worker, "PRIVATE steer", undefined, false, undefined, true);
    await waitFor(() => t.notes(t.assistant).length === 1 && t.idle(t.worker) && t.idle(t.assistant), "the bare report");
    feedSdk(t.backend, t.worker, { type: "assistant", uuid: "own", session_id: "s", message: { content: [{ type: "text", text: "PRIVATE more" }] } });
    await waitFor(() => t.statusOf(t.worker) === "running", "its own turn");
    feedSdk(t.backend, t.worker, { type: "result", subtype: "success", is_error: false });
    await waitFor(() => t.statusOf(t.worker) === "idle", "its end");
    await sleep(50);
    expect(t.notes(t.assistant)).toHaveLength(1);
  });

  it("counts another thread's message as the user's once they edited it", async () => {
    const t = await watchedWorker();
    const release = holdNextTurn(t.runners[t.runnerThreads.findLastIndex(({ id }) => id === t.worker)]);
    t.send("the assignment", false);
    t.send("a correction", false);
    const [{ id }] = t.backend.getQueue(t.worker).items;
    t.backend.updateQueuedMessage(id, { editor: "w", text: "PRIVATE correction" });
    await t.backend.sendQueuedMessage(id, "steer");
    t.backend["watchDelivery"].tellWatchers(t.worker, { kind: "finished", lastReply: "PRIVATE", settled: false } as never);
    await waitFor(() => t.notes(t.assistant).length > 0, "the bare report");
    expect(t.notes(t.assistant)).toEqual([expect.stringMatching(/\) finished\.\n/)]);
    release();
  });

  it("tells an assistant once, when the work a joined assignment left running is over too", async () => {
    let finish!: () => void;
    const t = await watchedWorker(() => new Promise<void>((resolve) => { finish = resolve; }));
    const { worker, assistant } = t;
    t.send("background", false);
    t.backend.sendUserMessage(worker, "PRIVATE steer", undefined, false, undefined, true);
    expect(t.queued(worker)).toEqual([]);
    await waitFor(() => t.statusOf(worker) === "idle" && t.backend["hasActiveTasks"](worker), "the turn's end");
    await sleep(50);
    expect(t.notes(assistant)).toEqual([]);
    finish();
    await waitFor(() => t.notes(assistant).length > 0 && t.idle(worker), "the bare report");
    // What the user starts next is theirs.
    t.send("PRIVATE words", true);
    await waitFor(() => t.notes(t.self).join("").includes("PRIVATE words"), "its reply");
    await sleep(50);
    expect(t.notes(assistant)).toEqual([expect.stringMatching(/\) finished\.\n/)]);
  });

  it.each(["steer", "note"])("tells an assistant its assignment's reply if only others joined it, with the user's own work still running (%s)", async (how) => {
    let finish!: () => void;
    const t = await watchedWorker(() => new Promise<void>((resolve) => { finish = resolve; }));
    const { worker, assistant } = t;
    t.send("background", true);
    await waitFor(() => t.statusOf(worker) === "idle" && t.backend["hasActiveTasks"](worker), "the user's own work");
    t.send("the assignment", false);
    if (how === "steer") {
      t.send("a correction", false);
      await t.backend.sendQueuedMessage(t.backend.getQueue(worker).items[0].id, "steer");
    }
    else t.backend["sendNimisNote"](worker, "News of its PR", undefined, { steer: true });
    await waitFor(() => t.notes(assistant).length > 0, "the reply");
    expect(t.notes(assistant)[0]).toMatch(/\) finished: "/);
    finish();
    await waitFor(() => !t.backend["hasActiveTasks"](worker) && t.idle(worker), "the user's work");
    await sleep(50);
    // How that went is theirs.
    expect(t.notes(assistant)).toHaveLength(1);
  });

  it("still knows after a restart that the user wrote into an assignment", async () => {
    const t = await watchedWorker();
    const { worker } = t;
    const [asked, wrote] = [false, true].map((fromUser, i) => {
      const uuid = "m" + i;
      t.store.appendEvent(worker, { kind: "user", text: uuid, uuid, ...(fromUser && { fromUser }) });
      return { uuid, text: uuid, seq: t.store.lastEventSequence(worker) };
    });
    const resume = (...inputs: typeof asked[]) => {
      t.backend["startTurn"](worker, "go on", "nudge", 0, false, undefined, inputs);
      const joined = t.backend["joinedTurns"].has(worker);
      t.backend["pending"].delete(worker);
      t.backend["ownTurns"].delete(worker);
      return joined;
    };
    expect([resume(asked, wrote), resume(asked), resume(wrote), resume(wrote, asked)]).toEqual([true, false, false, false]);
  });

  describe("a report held while the assistant is snoozed", () => {
    /** An assistant snoozed while its assignment ran, with the report on it held. */
    async function heldReport(assignment: string, mode?: Thread["permissionMode"]) {
      const t = await watchedWorker(undefined, mode);
      t.backend.unwatchThread(t.self, t.worker);
      t.send(assignment, false);
      await waitFor(() => t.statusOf(t.worker) === "running", "the assignment");
      t.backend.snoozeThread(t.assistant, 60);
      const held = () => t.backend["watchDelivery"]["heldNews"].filter(row => row.watcher === t.assistant);
      await waitFor(() => held().length === 1 && !isBusy(t.statusOf(t.worker)!), "the held report");
      const wake = async () => {
        t.backend.unsnoozeThread(t.assistant);
        await waitFor(() => t.notes(t.assistant).length > 0, "the note on waking");
        await sleep(100);
        expect(held()).toEqual([]);
        return t.notes(t.assistant);
      };
      return { ...t, held, wake };
    }

    it.each([["slow work", "finished"], ["slow apierror", "failed"]])("reaches it though the user wrote to the worker meanwhile (%s)", async (assignment, outcome) => {
      const t = await heldReport(assignment);
      const [{ line }] = t.held();
      expect(line).toContain(outcome);
      const turns = t.results(t.worker).length;
      t.send("private note", true);
      await waitFor(() => t.results(t.worker).length > turns && t.idle(t.worker), "the user's turn");
      expect(await t.wake()).toEqual([watchNote([line])]);
      t.backend.shutdown();
    });

    it("reaches it while the worker is still on the user's message", async () => {
      const t = await heldReport("slow work");
      const [{ line }] = t.held();
      const release = holdNextTurn(t.runners[t.runnerThreads.findLastIndex(({ id }) => id === t.worker)]);
      t.send("private note", true);
      await waitFor(() => t.statusOf(t.worker) === "running", "the user's turn");
      expect(await t.wake()).toEqual([watchNote([line])]);
      release();
      await waitFor(() => t.idle(t.worker), "the user's turn to end");
      await sleep(100);
      expect(t.notes(t.assistant)).toHaveLength(1);
      t.backend.shutdown();
    });

    it("gives way to the report on a later assignment", async () => {
      const t = await heldReport("slow work");
      const turns = t.results(t.worker).length;
      t.send("private note", true);
      await waitFor(() => t.results(t.worker).length > turns && t.idle(t.worker), "the user's turn");
      t.send("second assignment", false);
      await waitFor(() => t.held()[0]?.line.includes("second assignment"), "the later report");
      const notes = await t.wake();
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain("second assignment");
      expect(notes[0]).not.toContain("slow work");
      t.backend.shutdown();
    });

    it("isn't sent once the work it's about was rolled back", async () => {
      const t = await heldReport("slow work");
      const { rollbacks } = t.backend;
      await t.backend.turnsRecorded();
      const seq = rollbackPoints(t.backend.getEvents(t.worker), "claude")[0].seq;
      const preview = await rollbacks.preview(t.worker, seq);
      await rollbacks.run(t.worker, seq, preview.blocked === null ? preview.state : "");
      const turns = t.results(t.worker).length;
      t.send("private note", true);
      await waitFor(() => t.results(t.worker).length > turns && t.idle(t.worker), "the user's turn");
      t.backend.unsnoozeThread(t.assistant);
      await waitFor(() => !t.held().length, "the wake");
      await sleep(100);
      expect(t.notes(t.assistant)).toEqual([]);
      t.backend.shutdown();
    });

    it("isn't sent while a later assignment is running", async () => {
      const t = await heldReport("slow work");
      const release = holdNextTurn(t.runners[t.runnerThreads.findLastIndex(({ id }) => id === t.worker)]);
      t.send("second assignment", false);
      await waitFor(() => t.statusOf(t.worker) === "running", "the later assignment");
      t.backend.unsnoozeThread(t.assistant);
      await sleep(200);
      expect(t.notes(t.assistant)).toEqual([]);
      release();
      await waitFor(() => t.notes(t.assistant).length === 1, "the later report");
      expect(t.notes(t.assistant)[0]).toContain("second assignment");
      t.backend.shutdown();
    });
  });

  it("recovers an interrupted direct report even after an intervening assignment", async () => {
    const t = await watchedWorker();
    const { worker, assistant } = t;
    t.send("start", true);
    t.backend["trackTask"](worker, { kind: "task", change: "started", taskId: "job", background: true });
    await waitFor(() => t.idle(worker), "direct turn");
    const original = t.store.directInputAt(worker);
    t.send("assignment", false);
    await waitFor(() => t.notes(assistant).length === 1 && t.idle(assistant), "assignment");
    t.backend["trackTask"](worker, { kind: "task", change: "ended", taskId: "job", status: "completed" });
    t.backend["onAgentEvent"](worker, { type: "turn-start" });
    t.backend["onAgentEvent"](worker, { type: "record", event: { kind: "reply", blocks: [{ type: "text", text: "private report" }] } });
    t.backend.shutdown();
    const second = await makeBackend(t.dir, { backend: { watchBatchMs: 5 } });
    await second.backend.resumeInterrupted();
    const notes = (id: string) => second.backend.getEvents(id).filter(({ event }) => event.kind === "user" && watchNoteLines(event.text));
    await waitFor(() => notes(t.self).length > 0, "resumed report");
    expect(notes(assistant)).toHaveLength(1);
    expect(second.store.directInputAt(worker)).toBe(original);
    second.backend.shutdown();
  });

  it("keeps a direct background task private through restart after its turn has ended", async () => {
    const t = await watchedWorker(() => new Promise(() => {}));
    const { worker, assistant } = t;
    await sleep(5);
    t.send("run a slow command in the background", true);
    await waitFor(() => t.idle(worker), "background turn");
    const original = t.store.directInputAt(worker);
    expect(original).not.toBeNull();
    t.backend.shutdown();
    const second = await makeBackend(t.dir, { backend: { watchBatchMs: 5 } });
    await second.backend.resumeInterrupted();
    const notes = (id: string) => second.backend.getEvents(id).filter(({ event }) => event.kind === "user" && watchNoteLines(event.text));
    await waitFor(() => notes(t.self).length > 0, "recovery report", 15000);
    expect(notes(assistant)).toEqual([]);
    expect(second.store.directInputAt(worker)).toBe(original);
    second.backend.shutdown();
  });

  it.each([true, false])("follows the second result when a failed turn leaves a steer unanswered (direct first %s)", async directFirst => {
    const t = await watchedWorker();
    const { worker, assistant } = t;
    t.send("slow apierror", directFirst);
    t.send("separate reply", !directFirst);
    await t.backend.sendQueuedMessage(t.backend.getQueue(worker).items[0].id, "steer");
    await waitFor(() => t.results(worker).length === 3 && t.idle(worker), "split results");
    expect(t.store.directInputAt(worker) !== null).toBe(!directFirst);
    await waitFor(() => t.notes(t.self).join("").includes("separate reply"), "second result");
    expect(t.notes(assistant).join("").includes("separate reply")).toBe(directFirst);
  });

  it("follows the original author through a resumed turn without granting the nudge user authority", async () => {
    const t = await watchedWorker();
    const { worker, assistant } = t;
    t.store.appendEvent(worker, { kind: "user", uuid: "direct", text: "original", fromUser: true });
    t.store.appendEvent(worker, { kind: "resumed", uuid: "resume", covers: ["direct"] });
    t.backend["startTurn"](worker, "question", "resume");
    await waitFor(() => t.notes(t.self).length > 0, "resumed question");
    t.backend.resolveApproval(t.backend.pendingApprovals().find(a => a.threadId === worker)!.id, false);
    await waitFor(() => t.notes(t.self).length > 1, "resumed reply");
    expect(t.notes(assistant)).toEqual([]);
    expect(t.store.directInputAt(worker)).not.toBeNull();
    expect(t.store.userMessage(worker, "resume")).toBeUndefined();
  });

  it.each([true, false])("keeps mixed steers private until the next assignment (direct first %s)", async directFirst => {
    const t = await watchedWorker();
    const { worker, assistant } = t;
    t.backend.sendMessage(worker, "slow question", assistant);
    for (const direct of [directFirst, !directFirst]) {
      if (direct) t.backend.sendUserMessage(worker, "private steer");
      else t.backend.sendMessage(worker, "delegated steer", assistant);
      await t.backend.sendQueuedMessage(t.backend.getQueue(worker).items[0].id, "steer");
    }
    await waitFor(() => t.notes(t.self).length > 0, "input request");
    t.backend.resolveApproval(t.backend.pendingApprovals().find(a => a.threadId === worker)!.id, false);
    await waitFor(() => t.notes(t.self).join("").includes("private steer"), "merged reply");
    // Not the question, nor the reply: only that its assignment is over.
    await waitFor(() => t.notes(assistant).length > 0, "the bare report");
    expect(t.notes(assistant)).toEqual([expect.stringMatching(/\) finished\.\n/)]);
    expect(t.store.directInputAt(worker)).not.toBeNull();
    t.backend.sendMessage(worker, "fresh assignment", assistant);
    await waitFor(() => t.notes(assistant).join("").includes("fresh assignment"), "next assignment");
    expect(t.store.directInputAt(worker)).toBeNull();
  });

  it.each([true, false])("keeps ambiguous reports private when a task finishes silently (direct first %s)", async directFirst => {
    const releases: (() => void)[] = [];
    let reports = false;
    const t = await watchedWorker(() => new Promise(resolve => releases.push(resolve)), undefined, () => reports);
    const { worker, assistant } = t;
    t.backend.sendMessage(worker, "background", assistant);
    await waitFor(() => t.idle(worker), "delegated task");
    t.backend.sendUserMessage(worker, "background");
    await waitFor(() => t.idle(worker) && releases.length === 2, "direct task");
    releases[directFirst ? 1 : 0]();
    await waitFor(() => t.backend.liveTasks()[worker].taskIds.length === 1, "silent completion");
    reports = true;
    releases[directFirst ? 0 : 1]();
    await waitFor(() => t.notes(t.self).join("").includes("benchmark"), "other watcher");
    expect(t.notes(assistant)).toEqual([]);
  });

  it.each([true, false])("keeps a late report separate from the previous reply (direct task %s)", async direct => {
    const t = await watchedWorker();
    const { worker, assistant } = t;
    t.send("start", direct);
    t.backend["trackTask"](worker, { kind: "task", change: "started", taskId: "late", background: true });
    await waitFor(() => t.idle(worker), "task running");
    t.send("previous reply", !direct);
    await waitFor(() => t.idle(worker) && (!direct || t.notes(assistant).length > 0), "intervening turn");
    t.backend["trackTask"](worker, { kind: "task", change: "ended", taskId: "late", status: "completed" });
    t.backend["giveUpOwnTurn"](worker);
    await waitFor(() => t.notes(t.self).length > 0 && t.idle(assistant), "timeout");
    const before = t.notes(assistant).length;
    t.backend["onAgentEvent"](worker, { type: "turn-start" });
    if (direct) t.backend["onAgentEvent"](worker, { type: "record", event: { kind: "reply", blocks: [{ type: "text", text: "late personal reply" }] } });
    t.backend["onAgentEvent"](worker, { type: "record", event: { kind: "turn-end", ok: true, durationMs: 1, turns: 1, sessionCostUsd: null } });
    await waitFor(() => t.notes(t.self).length >= 2, "late completion");
    const notes = t.notes(assistant).slice(before);
    expect(notes).toHaveLength(direct ? 0 : 1);
    expect(notes.join("")).not.toContain("previous reply");
  });

  it("reports the intervening assignment only once when a direct task stops silently", async () => {
    const t = await watchedWorker(() => new Promise(() => {}));
    const { worker, assistant } = t;
    t.backend.sendUserMessage(worker, "background");
    await waitFor(() => t.idle(worker), "direct background task");
    t.backend.sendMessage(worker, "assignment", assistant);
    await waitFor(() => t.notes(assistant).length === 1 && t.idle(assistant), "delegated reply delivered");
    await t.backend.stopTask(worker, t.backend.liveTasks()[worker].taskIds[0]);
    await waitFor(() => t.notes(t.self).join("").includes("assignment"), "other watcher");
    expect(t.notes(assistant)).toHaveLength(1);
  });

  it("does not reattribute a private report when the remaining task stops silently", async () => {
    const releases: (() => void)[] = [];
    const t = await watchedWorker(() => new Promise(resolve => releases.push(resolve)));
    const { worker, assistant } = t;
    t.backend.sendUserMessage(worker, "background");
    await waitFor(() => t.idle(worker), "direct background task");
    t.backend.sendMessage(worker, "background", assistant);
    await waitFor(() => t.idle(worker) && releases.length === 2, "delegated background task");
    releases[0]();
    await waitFor(() => t.results(worker).length === 4 && t.idle(worker), "private report");
    await t.backend.stopTask(worker, t.backend.liveTasks()[worker].taskIds[0]);
    await waitFor(() => t.notes(t.self).join("").includes("benchmark"), "other watcher");
    expect(t.notes(assistant)).toEqual([]);
  });

  it("forwards a delegated subagent approval during a direct turn", async () => {
    const t = await watchedWorker();
    const { worker, assistant } = t;
    t.backend.sendMessage(worker, "delegated", assistant);
    t.backend["trackTask"](worker, { kind: "task", change: "started", taskId: "child", type: "agent", background: true });
    await waitFor(() => t.idle(worker), "delegated task");
    t.backend.sendUserMessage(worker, "personal slow");
    const answer = t.backend["requestApproval"](worker, "Bash", {}, "call", undefined, new AbortController().signal, "child");
    const request = t.backend.pendingApprovals().find(a => a.threadId === worker)!;
    await waitFor(() => t.notes(assistant).join("").includes(request.id), "delegated approval");
    t.backend.resolveApproval(request.id, true);
    await answer;
    await waitFor(() => t.idle(worker), "personal reply");
    expect(t.notes(assistant).join("")).not.toContain("personal slow");
  });

  it.each([true, false])("routes native reviewer approvals by assignment origin (direct %s)", async direct => {
    const t = await watchedWorker();
    const { worker, assistant } = t;
    t.send("initial", direct);
    const launch = (id: string, parentTaskId?: string, resumed = false) => t.backend["trackTask"](worker, {
      kind: "task", change: "started", taskId: "codex-agent:" + id, parentTaskId, type: "agent", background: true, ambient: true,
      codex: { sessionId: "s", threadId: id, owner: parentTaskId ?? "s", resumed },
    });
    launch("review");
    await waitFor(() => t.idle(worker), "first assignment");
    t.send("next slow", !direct);
    launch("nested", "codex-agent:review");
    launch("restored", undefined, true);
    const requests = ["codex-agent:nested", "codex-agent:restored", "external"].map(agent =>
      t.backend["requestApproval"](worker, "Bash", {}, agent, undefined, new AbortController().signal, agent));
    const pending = t.backend.pendingApprovals().filter(a => a.threadId === worker);
    expect(pending).toHaveLength(3);
    await waitFor(() => pending.every(a => t.notes(t.self).join("").includes(a.id)), "ordinary watcher");
    if (!direct) await waitFor(() => t.notes(assistant).join("").includes(pending[0].id), "delegated reviewer");
    for (const a of pending) {
      expect(t.notes(assistant).join("").includes(a.id)).toBe(!direct && a.agentId === "codex-agent:nested");
      t.backend.resolveApproval(a.id, false);
    }
    await Promise.all(requests);
  });

  it.each(["turn", "activity", "followup"])("keeps ambiguous Codex approvals private after %s", async first => {
    const t = await watchedWorker();
    const { worker, assistant } = t;
    const events = new CodexEvents("root");
    const saved: ThreadEvent[] = [];
    const send = (threadId: string, method: string, params: object) => {
      for (const e of events.notification(method, { threadId, ...params })) {
        if (e.type !== "record") continue;
        saved.push(e.event);
        if (e.event.kind === "task") t.backend["trackTask"](worker, e.event);
      }
    };
    const launch = (owner: string, id: string) => send(owner, "item/completed", {
      item: { type: "subAgentActivity", kind: "started", agentThreadId: id, id },
    });
    t.send("initial", first !== "followup");
    launch("root", "review");
    launch("review", "nested");
    expect(events.reviewerId("nested")).toBe("codex-agent:nested");
    await waitFor(() => t.idle(worker), "first turn");
    t.send("next slow", first === "followup");
    if (first === "followup") {
      send("root", "item/completed", { item: { type: "collabAgentToolCall", tool: "followupTask",
        status: "completed", receiverThreadIds: ["review"], id: "again", prompt: "personal" } });
    } else {
      events.setThread("root", [...saved]);
      if (first === "turn") send("review", "turn/started", { turn: { id: "again" } });
      else launch("root", "review");
      expect(saved.at(-1)).toMatchObject({ kind: "task", codex: { resumed: true } });
    }
    const requests = ["review", "nested"].map(id => t.backend["requestApproval"](worker, "Bash", {}, id,
      undefined, new AbortController().signal, events.reviewerId(id) ?? "external"));
    const pending = t.backend.pendingApprovals().filter(a => a.threadId === worker);
    expect(pending).toHaveLength(2);
    await waitFor(() => pending.every(a => t.notes(t.self).join("").includes(a.id)), "ordinary watcher");
    for (const a of pending) {
      expect(t.notes(assistant).join("")).not.toContain(a.id);
      t.backend.resolveApproval(a.id, false);
    }
    await Promise.all(requests);
  });

  it("keeps the initial UI prompt direct when watched mid-turn", async () => {
    const t = await setUp(5);
    const assistant = (await t.backend.createAssistant({ permissionMode: "auto" })).id;
    const api = createHandlers(t.backend, {
      pickDirectory: async () => null, openPath: vi.fn(), launch: vi.fn(), speech: new FakeSpeech(() => {}),
    });
    const worker = await api.createThread({ projectId: t.project.id, prompt: "slow", workspace: "local" }) as Thread;
    t.backend.watchThread(assistant, worker.id, ALL);
    t.backend.watchThread(t.self, worker.id, ALL);
    await waitFor(() => t.notes(t.self).length > 0, "first reply");
    expect(t.notes(assistant)).toEqual([]);
  });

  it.each([[true, true], [true, false], [false, true], [false, false]])("attributes background reports to their starting turn (direct %s, still busy %s)", async (direct, busy) => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const t = await watchedWorker(() => gate);
    const { worker, assistant } = t;
    t.send("background", direct);
    await waitFor(() => t.idle(worker), "task started");
    t.send("intervening message slow", !direct);
    if (!busy) await waitFor(() => t.idle(worker), "intervening reply");
    release();
    await waitFor(() => t.notes(t.self).join("").includes("benchmark"), "background report");
    await waitFor(() => t.notes(assistant).length > 0 && t.idle(assistant), "delegated work");
    const reports = t.notes(assistant).join("");
    expect(reports).toContain(direct ? "intervening message" : "benchmark");
    expect(reports).not.toContain(direct ? "benchmark" : "intervening message");
  });

  it("keeps a direct subagent approval private while a delegated reply precedes another direct turn", async () => {
    const t = await watchedWorker();
    const { worker, assistant } = t;
    t.backend.sendUserMessage(worker, "personal");
    t.backend["trackTask"](worker, { kind: "task", change: "started", taskId: "child", type: "agent", background: true });
    await waitFor(() => t.idle(worker), "personal reply");
    t.backend.sendMessage(worker, "delegated slow", assistant);
    t.backend.sendUserMessage(worker, "another personal message");
    t.backend["trackTask"](worker, { kind: "task", change: "started", taskId: "nested", parentTaskId: "child", type: "agent" });
    const answer = t.backend["requestApproval"](worker, "Bash", {}, "call", undefined, new AbortController().signal, "nested");
    const request = t.backend.pendingApprovals().find(a => a.threadId === worker)!;
    await waitFor(() => t.notes(t.self).join("").includes(request.id), "subagent approval");
    t.backend.resolveApproval(request.id, true);
    await answer;
    await waitFor(() => t.idle(worker) && t.notes(assistant).length > 0, "delegated reply");
    const reports = t.notes(assistant).join("");
    expect(reports).toContain("delegated slow");
    expect(reports).not.toContain(request.id);
    expect(reports).not.toContain("another personal message");
  });

  it.each(["text", "attachment"])("treats a queued %s replacement in the user editor as direct", async edit => {
    const t = await watchedWorker();
    const { worker, assistant } = t;
    t.backend.sendUserMessage(worker, "hello");
    t.backend.sendMessage(worker, "delegated", assistant);
    const [item] = t.backend.getQueue(worker).items;
    t.backend.updateQueuedMessage(item.id, edit === "text" ? { editor: "window", text: "personal" } : {
      editor: "window", attachments: [{ kind: "upload", name: "file.txt", data: "YQ==", mediaType: "text/plain" }],
    });
    await waitFor(() => t.notes(t.self).length > 0 && t.idle(worker), "edited reply");
    expect(t.notes(assistant)).toEqual([]);
  });

  it("preserves delegated handoffs on both sides of a queued user question", async () => {
    const t = await watchedWorker();
    const { worker, assistant } = t;
    t.backend.sendMessage(worker, "first assignment", assistant);
    t.backend.sendUserMessage(worker, "question");
    t.backend.sendMessage(worker, "next assignment", assistant);
    expect(t.queued(worker)).toHaveLength(2);
    await waitFor(() => t.notes(t.self).length > 0 && t.notes(assistant).length > 0, "question and first handoff");
    const request = t.backend.pendingApprovals().find(a => a.threadId === worker)!;
    expect(t.notes(t.self).join("")).toContain(request.id);
    expect(t.notes(assistant).join("")).toContain("first assignment");
    t.backend.resolveApproval(request.id, false);
    await waitFor(() => t.idle(worker) && t.notes(assistant).length >= 2, "next handoff");
    expect(t.notes(assistant).join("")).toContain("next assignment");
    expect(t.notes(assistant).join("")).not.toContain(request.id);
  });

  it("keeps direct approvals and terminal events visible to the user and other watchers only", async () => {
    const t = await watchedWorker(undefined, "auto");
    const { worker, assistant } = t;
    const before = t.events.length;
    // The fake watcher would approve it itself, so its turn on the news is held until the user has.
    const release = holdNextTurn(t.runners[0]);
    t.backend.sendUserMessage(worker, "tool");
    await waitFor(() => t.notes(t.self).length === 1, "approval");
    t.backend.resolveApproval(t.backend.pendingApprovals().find(a => a.threadId === worker)!.id, true);
    release();
    await waitFor(() => t.notes(t.self).length === 2, "completion");
    t.backend.sendUserMessage(worker, "slow");
    await t.backend.interruptThread(worker);
    await waitFor(() => t.notes(t.self).length === 3, "stop");
    t.backend.sendUserMessage(worker, "fail now");
    await waitFor(() => t.notes(t.self).length === 4, "failure");
    expect(t.events.slice(before).flatMap(e => e.type === "thread-attention" && e.threadId === worker ? [e.reason] : []))
      .toEqual(["approval", "finished", "finished", "failed"]);
    expect([...t.notes(assistant), ...t.queued(assistant)]).toEqual([]);
    t.backend["watchDelivery"].tellWatchers(worker, { kind: "pr", ref: "acme/app#1", change: "merged" });
    await waitFor(() => t.notes(assistant).length === 1, "independent PR event");
    expect(t.notes(assistant)[0]).toContain("acme/app#1");
  });
});

describe("suspended watches", () => {
  async function linked() {
    const t = await setUp(25);
    const worker = await t.start();
    const status = { head: "a", checks: "pending" as const, running: 1, conflicts: false, unresolved: 0, review: null, failed: [] };
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "Change", state: "open", status });
    await t.backend.addLink(worker, "acme/app#1", "implementing");
    await t.backend.refreshLinks(worker);
    t.backend.watchThread(t.self, worker, ["pr", "pr-ci", "pr-review"], { verbosePr: "acme/app#1" });
    return { ...t, worker };
  }

  it("restores subscriptions across restart and implicit reopen without polling or replay", async () => {
    const t = await linked();
    const { self, worker, github } = t;
    const saved = t.backend.watchesOf(self);
    await t.backend.settleThread(worker);
    expect(t.backend.watchesOf(self, true).watching).toEqual([]);
    expect(JSON.parse((await t.call("current_thread")).text).watching).toBeUndefined();
    t.backend.shutdown();
    github.setStatus("acme/app", 1, { checks: "failing", running: 0, unresolved: 2, conflicts: true });
    const u = await makeBackend(t.dir, { github, backend: { watchBatchMs: 10 } });
    const calls = github.queries.length;
    await u.backend.refreshLinks();
    expect(github.queries).toHaveLength(calls);
    expect(u.backend.watchesOf(self)).toEqual(saved);
    expect(u.backend.watchesOf(self, true).watching).toEqual([]);
    u.backend.sendMessage(worker, "continue");
    await u.backend.refreshLinks(worker);
    await waitFor(() => u.results(worker).length === 2, "worker reopened");
    expect(u.backend.watchesOf(self, true)).toEqual(saved);
    await sleep(60);
    expect(u.results(self)).toHaveLength(1);
    github.setStatus("acme/app", 1, { checks: "passing" });
    await u.backend.refreshLinks(worker);
    await waitFor(() => u.results(self).length === 2, "future news");
    expect(u.backend.getEvents(self).filter(e => e.event.kind === "user").at(-1)?.event).toMatchObject({ text: expect.stringContaining("CI rollup passing") });
    u.backend.shutdown();
  });

  it("discards in-flight results and retains the reopen baseline through an offline restart", async () => {
    const t = await linked();
    const { self, worker, github } = t;
    let release!: () => void;
    github.hold = new Promise(resolve => { release = resolve; });
    const calls = github.queries.length;
    github.setStatus("acme/app", 1, { conflicts: true });
    const checking = t.backend.refreshLinks(worker);
    await waitFor(() => github.queries.length > calls, "checking");
    await t.backend.settleThread(worker);
    release();
    await checking;
    expect(t.thread(worker)?.links[0].pr?.conflicts).toBe(false);
    expect(t.notes(self)).toEqual([]);
    github.failWith = new Error("offline");
    t.backend.unsettleThread(worker);
    await t.backend.refreshLinks(worker);
    t.backend.shutdown();
    github.failWith = null;
    const u = await makeBackend(t.dir, { github, backend: { watchBatchMs: 10 } });
    await u.backend.refreshLinks(worker);
    expect(u.thread(worker)?.links[0].pr?.conflicts).toBe(true);
    await sleep(60);
    expect(u.results(self)).toHaveLength(1);
    u.backend.shutdown();
  });

  it("drops a superseded batch on quick reopen and honors an explicit unwatch while dormant", async () => {
    const t = await linked();
    t.github.setStatus("acme/app", 1, { unresolved: 1 });
    await t.backend.refreshLinks(t.worker);
    await t.backend.settleThread(t.worker);
    t.backend.unsettleThread(t.worker);
    await t.backend.refreshLinks(t.worker);
    await sleep(70);
    expect(t.notes(t.self)).toEqual([]);
    await t.backend.settleThread(t.worker);
    expect(t.backend.unwatchThread(t.self, t.worker)).toBe(true);
    t.backend.unsettleThread(t.worker);
    expect(t.backend.watchesOf(t.self).watching).toEqual([]);
    t.backend.shutdown();
  });

  it("prunes stale rows after restart, keeping user text and other workers' outcomes", async () => {
    const t = await linked();
    const other = await t.start();
    const saved = watchNote([watchLine(t.thread(t.worker)!, { kind: "pr", ref: "acme/app#1", change: "conflicts" })]);
    t.store.enqueue({ id: "user", threadId: t.self, text: saved, attachments: [], createdAt: Date.now() });
    t.backend["queuePaused"].set(t.self, "stopped");
    t.backend.watchThread(t.self, other, ["finished"]);
    t.backend["watchDelivery"].tellWatchers(other, { kind: "finished", lastReply: "done" });
    t.backend.watchThread(t.self, t.worker, ["finished", "pr"]);
    t.backend["watchDelivery"].tellWatchers(t.worker, { kind: "finished", lastReply: "worker result" });
    t.github.setStatus("acme/app", 1, { conflicts: true });
    await t.backend.refreshLinks(t.worker);
    await waitFor(() => t.queued(t.self).length === 2, "mixed report");
    expect(t.queued(t.self)[1]).toContain("worker result");
    expect(parseThreadNews(t.queued(t.self)[1])?.map(row => row.status)).toContain("Conflicts");
    t.backend.shutdown();
    const u = await makeBackend(t.dir, { github: t.github });
    await u.backend.settleThread(t.worker);
    expect(u.queued(t.self)).toEqual([saved, expect.stringContaining(other)]);
    expect(u.queued(t.self)[1]).toContain("worker result");
    expect(parseThreadNews(u.queued(t.self)[1])?.map(row => row.status)).toEqual(["Finished", "Finished"]);
    expect(u.backend.unwatchThread(t.self, t.worker)).toBe(true);
    expect(u.queued(t.self)).toEqual([saved, expect.stringContaining(other)]);
    expect(u.queued(t.self)[1]).not.toContain(t.worker);
    await u.backend.settleThread(t.self);
    u.backend.shutdown();
    const v = await makeBackend(t.dir, { github: t.github });
    v.backend.unsettleThread(t.self);
    expect(v.queued(t.self)).toEqual([saved]);
    expect(v.results(t.self)).toHaveLength(1);
    v.backend.shutdown();
  });

  it("suppresses a dormant watcher's catch-up only for that watcher", async () => {
    const t = await linked();
    const other = await t.start();
    t.backend.watchThread(other, t.worker, ["pr-review"]);
    await t.backend.settleThread(t.self);
    t.github.setStatus("acme/app", 1, { unresolved: 1 });
    t.backend.unsettleThread(t.self);
    await t.backend.refreshLinks(t.worker);
    await waitFor(() => t.notes(other).length === 1 && t.idle(other), "continuing watcher");
    expect(t.notes(t.self)).toEqual([]);
    t.github.setStatus("acme/app", 1, { unresolved: 2 });
    await t.backend.refreshLinks(t.worker);
    await waitFor(() => t.notes(t.self).length === 1 && t.notes(other).length === 2, "future review");
    t.backend.shutdown();
  });

  it.each(["cancel", "save", "restart"])("handles a queued report open in the editor on suspension (%s)", async action => {
    const t = await linked();
    t.store.enqueue({ id: "user", threadId: t.self, text: "ordinary", attachments: [], createdAt: Date.now() });
    t.backend["queuePaused"].set(t.self, "stopped");
    t.github.setStatus("acme/app", 1, { conflicts: true });
    await t.backend.refreshLinks(t.worker);
    await waitFor(() => t.queued(t.self).length === 2, "report");
    const item = t.backend.getQueue(t.self).items[1];
    t.backend.updateQueuedMessage(item.id, { editor: "a", editing: true });
    await t.backend.settleThread(t.worker);
    t.backend.unsettleThread(t.worker);
    await t.backend.refreshLinks(t.worker);
    expect(t.queued(t.self)).toEqual(["ordinary", item.text]);
    if (action === "restart") {
      t.backend.shutdown();
      const u = await makeBackend(t.dir);
      expect(u.queued(t.self)).toEqual(["ordinary"]);
      u.backend.shutdown();
    } else {
      t.backend.updateQueuedMessage(item.id, { editor: "a", editing: false, ...(action === "save" && { text: item.text }) });
      expect(t.queued(t.self)).toEqual(action === "save" ? ["ordinary", item.text] : ["ordinary"]);
      t.backend.shutdown();
    }
  });

  it("suspends approval authority until the watcher reopens", async () => {
    const t = await setUp();
    const worker = await t.start("hello", "auto");
    t.backend.watchThread(t.self, worker, ["needs-input"]);
    await t.backend.settleThread(t.self);
    t.backend.sendMessage(worker, "run a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "approval");
    const answer = () => t.backend.answerForThread(t.self, worker, t.backend.pendingApprovals()[0].id, { allow: true });
    expect(answer).toThrow(/settled/);
    expect(t.backend.allowBlocked(t.self, t.backend.pendingApprovals()[0].id)).toMatch(/settled/);
    expect(t.backend.pendingApprovals()).toHaveLength(1);
    t.backend.unsettleThread(t.self);
    expect(t.backend.allowBlocked(t.self, t.backend.pendingApprovals()[0].id)).toBeNull();
    answer();
    await waitFor(() => t.idle(worker), "approved");
    t.backend.shutdown();
  });

  it("does not replay pending news to a watcher that settles and reopens", async () => {
    const t = await linked();
    t.github.setStatus("acme/app", 1, { unresolved: 1 });
    await t.backend.refreshLinks(t.worker);
    await t.backend.settleThread(t.self);
    expect(t.backend.watchesOf(t.worker, true).watchedBy).toEqual([]);
    t.backend.unsettleThread(t.self);
    await sleep(70);
    expect(t.notes(t.self)).toEqual([]);
    t.github.setStatus("acme/app", 1, { unresolved: 2 });
    await t.backend.refreshLinks(t.worker);
    await waitFor(() => t.notes(t.self).length === 1, "future review");
    t.backend.shutdown();
  });
});

describe("watch news delivery", () => {
  async function fixture() {
    const t = await setUp(null);
    const a = await t.start("one");
    const b = await t.start("two");
    for (const id of [a, b]) t.backend.watchThread(t.self, id, ALL);
    const backend = t.backend as unknown as {
      checkUsageStop(): void;
    };
    const tell = (threadId: string, news: WatchNews) => t.backend["watchDelivery"].tellWatchers(threadId, news);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      t.backend.shutdown();
      vi.useRealTimers();
      vi.restoreAllMocks();
    });
    return { ...t, a, b, backendHooks: backend, tell };
  }

  it("shows quoted requests and PRs without the transport escaping", () => {
    const thread = { id: "a", title: "a", links: [{
      kind: "github-pr" as const, role: "implementing" as const, ref: "a/b#1", title: 'Fix "login"', url: null,
    }] };
    const report = watchReport(thread, { kind: "approval", toolName: "Bash", approvalId: "one", input: { command: 'echo "my file"' } })!;
    expect(report.update).toMatchObject({ request: 'Bash: "echo "my file""', pr: '"Fix "login"" a/b#1' });
    expect(parseThreadNews(watchNote([report.line]))).toMatchObject([{ request: report.update.request, pr: report.update.pr }]);
  });

  it("suppresses same-turn repeats but preserves identical failures on different turns", async () => {
    const t = await fixture();
    t.backend["queuePaused"].set(t.self, "stopped");
    for (let turn = 0; turn < 2; turn++) {
      t.store.appendEvent(t.a, { kind: "error", text: "oops" });
      t.tell(t.a, { kind: "failed", error: "oops" });
      t.tell(t.a, { kind: "failed", error: "oops" });
    }
    await Promise.resolve();
    expect(watchNoteLines(t.queued(t.self)[0])).toHaveLength(2);
  });

  it("bounds legacy held turn keys on restart before returning them to a paused queue", async () => {
    const t = await fixture();
    const news = { kind: "finished", lastReply: "a".repeat(500) + "private tail" } as const;
    t.backend.snoozeThread(t.a, 60);
    t.store.setSetting("snoozedNews", [{
      worker: t.a, watcher: t.self, source: "turn", event: news.kind, key: JSON.stringify(news),
      seq: t.store.listMessageEvents(t.a, 1)[0].seq, line: watchLine(t.thread(t.a)!, news), urgent: false,
    }]);
    t.backend["queuePaused"].set(t.self, "stopped");
    t.backend["saveQueuePauses"]();
    vi.useRealTimers();
    t.backend.shutdown();
    const u = await makeBackend(t.dir);
    onTestFinished(() => u.backend.shutdown());
    u.backend.unsnoozeThread(t.a);
    await waitFor(() => u.queued(t.self).length === 1, "restored report");
    expect(JSON.stringify(u.store.getValue("watchQueue.v1"))).not.toContain("private tail");
  });

  it("delivers structured requests directly to an idle watcher", async () => {
    const t = await fixture();
    t.tell(t.a, { kind: "approval", approvalId: "direct", toolName: "tool/with:punctuation", input: {} });
    await Promise.resolve();
    expect(parseThreadNews(t.notes(t.self)[0])).toBeNull();
    expect(buildItems(t.backend.getEvents(t.self))).toContainEqual(expect.objectContaining({
      watchUpdates: [expect.objectContaining({ approvalId: "direct", request: "tool/with:punctuation." })],
    }));
  });

  it("keeps structured approvals and failure identities across a mixed queue restart", async () => {
    const t = await fixture();
    t.backend["queuePaused"].set(t.self, "stopped");
    const input = { secret: "never store raw input" };
    for (const approvalId of ["one", "two"]) {
      t.tell(t.a, { kind: "approval", approvalId, toolName: "tool/with:punctuation", input });
    }
    const prefix = "x".repeat(301);
    for (const suffix of ["a", "b"]) t.tell(t.b, { kind: "failed", error: prefix + suffix });
    await Promise.resolve();
    const [queued] = t.store.listQueue(t.self);
    expect(parseThreadNews(queued.text)).toBeNull();
    const saved = t.store.getValue<Record<string, { reports: unknown[] }>>("watchQueue.v1")![queued.id];
    expect(saved.reports).toMatchObject([
      { update: { id: t.a, approvalId: "one" } }, { update: { id: t.a, approvalId: "two" } },
      { update: { id: t.b, status: "Failed" } }, { update: { id: t.b, status: "Failed" } },
    ]);
    expect(JSON.stringify(saved)).not.toContain(input.secret);
    expect(JSON.stringify(saved)).not.toContain(prefix);
    t.backend["saveQueuePauses"]();
    vi.useRealTimers();
    t.backend.shutdown();
    const u = await makeBackend(t.dir);
    onTestFinished(() => u.backend.shutdown());
    await u.backend.resumeInterrupted();
    expect(u.backend.getQueue(t.self).paused).toBe("stopped");
    expect(u.backend["queueAuthors"].has(queued.id)).toBe(false);
    u.backend.unwatchThread(t.self, t.b);
    expect(u.queued(t.self)[0]).not.toContain(t.b);
    u.backend.resumeQueue(t.self);
    await waitFor(() => !u.queued(t.self).length, "dispatch");
    expect(buildItems(u.backend.getEvents(t.self))).toContainEqual(expect.objectContaining({
      watchUpdates: [expect.objectContaining({ approvalId: "one" }), expect.objectContaining({ approvalId: "two" })],
    }));
  });

  it("reads legacy sequence digests and migrates only retained rows when snoozing", async () => {
    const t = await fixture();
    const line = (id: string) => watchLine(t.thread(id)!, { kind: "finished", lastReply: "saved" });
    const text = watchNote([line(t.a), line(t.b)]);
    const digest = (value: string) => createHash("sha256").update(value).digest("hex");
    t.store.enqueue({ id: "old", threadId: t.self, text, attachments: [], createdAt: Date.now() });
    t.store.setSetting("watchQueue.v1", { old: { hash: digest(text), sequences: { [digest("- " + line(t.a))]: 42 } } });
    vi.useRealTimers();
    t.backend.shutdown();
    const u = await makeBackend(t.dir);
    onTestFinished(() => u.backend.shutdown());
    u.backend.snoozeThread(t.a, 60);
    expect(u.store.getValue("snoozedNews")).toMatchObject([{ worker: t.a, seq: 42 }]);
    expect(u.store.getValue("watchQueue.v1")).toMatchObject({ old: { reports: [{ update: { id: t.b } }] } });
    const [queued] = u.store.listQueue(t.self);
    u.backend.updateQueuedMessage(queued.id, { editor: "test", text });
    expect(u.store.getValue("watchQueue.v1")).toEqual({});
    u.backend.unwatchThread(t.self, t.b);
    expect(u.queued(t.self)).toEqual([text]);
  });

  it("groups by first appearance, preserving transitions without sliding the deadline", async () => {
    const t = await fixture();
    const finished = { kind: "finished", lastReply: "done" } as const;
    t.tell(t.a, finished);
    vi.advanceTimersByTime(3500);
    t.tell(t.b, { kind: "pr", ref: "app#2", change: "merged" });
    t.tell(t.a, finished);
    t.tell(t.b, { kind: "pr", ref: "app#3", change: "closed" });
    t.tell(t.b, { kind: "pr", ref: "app#2", change: "merged" });
    t.tell(t.a, { kind: "stopped" });
    t.tell(t.a, finished);
    vi.advanceTimersByTime(499);
    expect(t.notes(t.self)).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(t.notes(t.self)).toEqual([watchNote([
      watchLine(t.thread(t.a)!, finished, t.project.name),
      watchLine(t.thread(t.a)!, { kind: "stopped" }, t.project.name),
      watchLine(t.thread(t.a)!, finished, t.project.name),
      watchLine(t.thread(t.b)!, { kind: "pr", ref: "app#2", change: "merged" }, t.project.name),
      watchLine(t.thread(t.b)!, { kind: "pr", ref: "app#3", change: "closed" }, t.project.name),
    ])]);
  });

  it("flushes a question immediately and gives the next batch its full window", async () => {
    const t = await fixture();
    t.tell(t.a, { kind: "stopped" });
    vi.advanceTimersByTime(3000);
    t.tell(t.b, { kind: "question", approvalId: "question-id", question: "When?" });
    await Promise.resolve();
    expect(t.notes(t.self)).toEqual([expect.stringMatching(new RegExp(t.a + "[\\s\\S]*question-id"))]);
    t.tell(t.b, { kind: "stopped" });
    t.tell(t.a, { kind: "finished", lastReply: "later" });
    t.backend.unwatchThread(t.self, t.b);
    t.backend.watchThread(t.self, t.b, ALL);
    vi.advanceTimersByTime(3999);
    expect(t.queued(t.self)).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(t.queued(t.self)).toEqual([expect.stringContaining("later")]);
    expect(t.queued(t.self)[0]).not.toContain(t.b);
  });

  it("drops answered requests before retry without delaying other approvals for routine news", async () => {
    const t = await fixture();
    vi.spyOn(t.backendHooks, "checkUsageStop").mockImplementationOnce(() => { throw new Error("usage stopped"); });
    const signal = new AbortController().signal;
    for (const tool of ["first", "second"]) {
      void t.backend["requestApproval"](t.a, "Bash", { command: "npm test" }, tool, undefined, signal);
    }
    await Promise.resolve();
    const [first, second] = t.backend.pendingApprovals();
    t.backend.resolveApproval(first.id, false);
    vi.advanceTimersByTime(3900);
    t.tell(t.b, { kind: "stopped" });
    vi.advanceTimersByTime(100);
    const [note] = t.notes(t.self);
    expect(note).toContain(second.id);
    expect(note).not.toContain(first.id);
    expect(note).toContain(t.b);
    t.backend.resolveApproval(second.id, false);
  });

  it("does not start a watcher for an approval resolved during backoff", async () => {
    const t = await fixture();
    vi.spyOn(t.backendHooks, "checkUsageStop").mockImplementationOnce(() => { throw new Error("usage stopped"); });
    const controller = new AbortController();
    void t.backend["requestApproval"](t.a, "Bash", {}, "tool", undefined, controller.signal);
    await Promise.resolve();
    vi.advanceTimersByTime(3900);
    controller.abort();
    t.tell(t.b, { kind: "stopped" });
    vi.advanceTimersByTime(3999);
    expect(t.notes(t.self)).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(t.notes(t.self)).toEqual([expect.stringContaining(t.b)]);
    expect(t.notes(t.self)[0]).not.toContain(t.a);
  });

  it("doesn't flush a replacement batch from an unwatched thread's urgent microtask", async () => {
    const t = await fixture();
    t.tell(t.a, { kind: "failed", error: "oops" });
    t.backend.unwatchThread(t.self, t.a);
    t.tell(t.b, { kind: "stopped" });
    await Promise.resolve();
    expect(t.notes(t.self)).toEqual([]);
    vi.advanceTimersByTime(4000);
    expect(t.notes(t.self)).toEqual([expect.stringContaining(t.b)]);
  });

  it("retries blocked urgent news alongside earlier routine news and distinct new requests", async () => {
    const t = await fixture();
    const check = vi.spyOn(t.backendHooks, "checkUsageStop").mockImplementationOnce(() => { throw new Error("usage stopped"); });
    const approval = { kind: "approval", toolName: "Bash", input: {}, approvalId: "first" } as const;
    t.tell(t.a, { kind: "stopped" });
    t.tell(t.b, approval);
    await Promise.resolve();
    expect(check).toHaveBeenCalledOnce();
    expect(t.notes(t.self)).toEqual([]);
    t.tell(t.b, { ...approval, approvalId: "second" });
    t.tell(t.b, approval);
    t.tell(t.b, { kind: "question", approvalId: "third", question: "When?" });
    await Promise.resolve();
    const [note] = t.notes(t.self);
    expect(note).toContain(t.a);
    expect(note.match(/first|second|third/g)).toEqual(["first", "second", "third"]);
    vi.advanceTimersByTime(4000);
    expect(t.queued(t.self)).toEqual([]);
    expect(t.notes(t.self)).toHaveLength(1);
  });

  it("consolidates only the watch tail while a watcher is busy", async () => {
    const t = await fixture();
    t.store.enqueue({ id: "user", threadId: t.self, text: "From Nimis: Updates", attachments: [], createdAt: Date.now() });
    t.backend["queuePaused"].set(t.self, "stopped");
    const finish = { kind: "finished", lastReply: "Lint passed" } as const;
    for (const event of [finish, finish, { ...finish, lastReply: "Tests passed" }]) {
      t.tell(t.a, event);
      vi.advanceTimersByTime(4000);
    }
    const [user, news] = t.queued(t.self);
    expect(user).toBe("From Nimis: Updates");
    expect(t.queued(t.self)).toHaveLength(2);
    expect(news.match(/Lint passed/g)).toHaveLength(1);
    expect(news).toContain("Tests passed");
    expect(parseThreadNews(news)?.map(row => row.id)).toEqual([t.a, t.a]);
  });

  it.each([
    '"Build" (a) finished. Linked PRs: org/app#1.',
    '"Build" (a) is waiting for approval req to use Bash.',
  ])("leaves saved inline edits outside the next report for %s", async line => {
    const t = await fixture();
    const note = watchNote([line, "Goal g: active, 1 decision"]);
    expect(parseThreadNews(note)).toHaveLength(2);
    t.store.enqueue({ id: "edit", threadId: t.self, text: note, attachments: [], createdAt: Date.now() });
    t.backend["queuePaused"].set(t.self, "stopped");
    const text = note.replace(line, line + " Please investigate.");
    t.backend.updateQueuedMessage("edit", { editor: "test", text });
    expect(parseThreadNews(text)).toBeNull();
    t.tell(t.a, { kind: "failed", error: "broken" });
    await Promise.resolve();
    expect(t.queued(t.self)).toEqual([text, expect.stringContaining("broken")]);
  });

  it.each(["edited", "attached"])("never rewrites an %s queue entry", async kind => {
    const t = await fixture();
    const note = watchNote(["Goal g: active, 2 review"]);
    const text = kind === "edited" ? note.replace("- Goal", "- My own text\n- Goal") : note;
    const attachments = kind === "attached" ? [{ kind: "file" as const, name: "x", path: "/tmp/x", size: 1 }] : [];
    t.store.enqueue({ id: "original", threadId: t.self, text, attachments, createdAt: Date.now() });
    t.backend["queuePaused"].set(t.self, "stopped");
    t.tell(t.a, { kind: "failed", error: "broken" });
    await Promise.resolve();
    expect(t.queued(t.self)).toEqual([text, expect.stringContaining("broken")]);
    expect(t.store.listQueue(t.self)[0].attachments).toEqual(attachments);
  });

  it("preserves saved edits even when the result still looks generated", async () => {
    const t = await fixture();
    const deliver = (line: string) => t.backend["watchDelivery"].deliverWatchNews(t.self, [line]);
    const saved = watchNote(["Goal g: active, 3 decision"]);
    t.store.enqueue({ id: "unknown", threadId: t.self, text: saved, attachments: [], createdAt: Date.now() });
    t.backend["queuePaused"].set(t.self, "stopped");
    deliver("Goal g: active, 2 review");
    const original = t.store.listQueue(t.self)[1];
    expect(original.text).toContain("2 review");
    t.backend.updateQueuedMessage(original.id, { editor: "test", text: saved });
    deliver("Goal g: active, 2 verified");
    deliver("Goal g: active, 2 verified, 3 blocked");
    expect(t.queued(t.self)).toEqual([saved, saved, watchNote(["Goal g: active, 2 verified, 3 blocked"])]);
  });

  it("keeps legacy queued rows and shows every urgent update when the timeline is collapsed", async () => {
    const t = await fixture();
    const older = [
      '"Previous" (old): its PR acme/app#1 was merged.',
      '"Previous" (old) finished its turn.',
      '"Previous" (old) was stopped partway through its turn.',
      '"Previous" (old): its PR acme/app#2 was closed.',
    ];
    t.store.enqueue({ id: "first", threadId: t.self, text: "Earlier message", attachments: [], createdAt: Date.now() });
    t.backend["queuePaused"].set(t.self, "stopped");
    t.backend["watchDelivery"].deliverWatchNews(t.self, older);
    t.tell(t.a, { kind: "failed", error: "oops" });
    t.tell(t.b, { kind: "pr", ref: "acme/app#3", change: "conflicts" });
    await Promise.resolve();
    for (const approvalId of ["one", "two"]) {
      t.tell(t.b, { kind: "approval", approvalId, toolName: "Bash", input: { command: "npm test" } });
    }
    t.tell(t.b, { kind: "question", approvalId: "three", question: "Continue?" });
    await Promise.resolve();

    expect(t.queued(t.self)).toHaveLength(2);
    const [, note] = t.queued(t.self);
    expect(note).toContain(older.map((line) => "- " + line).join("\n"));
    expect(note).toContain("approval one");
    expect(note).toContain("approval two");
    const updates = parseThreadNews(note)!;
    expect(updates.slice(4).every((update) => update.project === t.project.name)).toBe(true);
    const { visible, rest } = groupThreadUpdates(updates);
    expect(visible.map((update) => update.status)).toEqual([
      "Failed", "Conflicts", "Needs approval", "Needs approval", "Needs answer", "Merged", "Finished", "Stopped",
    ]);
    expect(rest).toMatchObject([{ id: "old", status: "Closed", pr: "acme/app#2" }]);
  });

  it("adds news behind what the user left paused during a usage stop, and sends nothing once that's over", async () => {
    const t = await fixture();
    t.store.enqueue({ id: "user", threadId: t.self, text: "queued", attachments: [], createdAt: Date.now() });
    t.backend["queuePaused"].set(t.self, "stopped");
    await t.backend.updateSettings({ usageStopPercent: 1 });
    t.tell(t.a, { kind: "failed", error: "oops" });
    await Promise.resolve();
    const queue = ["queued", expect.stringContaining("oops")];
    expect(t.queued(t.self)).toEqual(queue);
    await t.backend.updateSettings({ usageStopPercent: null });
    vi.advanceTimersByTime(4000);
    expect(t.queued(t.self)).toEqual(queue);
    expect(t.backend.getQueue(t.self).paused).toBe("stopped");
    expect(t.notes(t.self)).toEqual([]);
  });

  it("keeps news out of a paused queue while the thread's folder is missing, and adds it once it's back", async () => {
    const t = await fixture();
    t.store.enqueue({ id: "user", threadId: t.self, text: "queued", attachments: [], createdAt: Date.now() });
    t.backend["queuePaused"].set(t.self, "stopped");
    const { cwd } = t.thread(t.self)!;
    renameSync(cwd, cwd + "-away");
    t.tell(t.a, { kind: "failed", error: "oops" });
    await Promise.resolve();
    expect(t.queued(t.self)).toEqual(["queued"]);
    renameSync(cwd + "-away", cwd);
    vi.advanceTimersByTime(4000);
    expect(t.queued(t.self)).toEqual(["queued", expect.stringContaining("oops")]);
    expect(t.notes(t.self)).toEqual([]);
  });

  it("retries a failed queue update without another event, keeping paused messages in place", async () => {
    const t = await fixture();
    t.store.enqueue({ id: "user", threadId: t.self, text: "queued", attachments: [], createdAt: Date.now() });
    t.backend["queuePaused"].set(t.self, "stopped");
    t.tell(t.a, { kind: "failed", error: "oops" });
    await Promise.resolve();
    expect(t.queued(t.self)).toEqual(["queued", expect.stringContaining("oops")]);
    vi.spyOn(t.store, "updateQueuedMessage").mockImplementationOnce(() => { throw new Error("busy"); });
    t.tell(t.b, { kind: "pr", ref: "app#2", change: "conflicts" });
    await Promise.resolve();
    expect(t.store.updateQueuedMessage).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(4000);
    expect(t.queued(t.self)).toEqual(["queued", expect.stringMatching(/oops[\s\S]*app#2/)]);
    expect(t.backend.getQueue(t.self).paused).toBe("stopped");
    expect(t.notes(t.self)).toEqual([]);
  });
});

describe("thread watches", () => {
  it("tells the thread that started another how its turn ended, in one note it takes a turn on", async () => {
    const t = await setUp();
    const child = await t.child("do the work");
    expect(t.backend.watchesOf(t.self)).toEqual({ watching: [{ threadId: child, events: ALL }], watchedBy: [] });
    await waitFor(() => t.notes(t.self).length === 1 && t.idle(t.self), "the note's turn");
    const [note] = t.notes(t.self);
    // The automatic title may change after the note is queued.
    expect(note).toContain(`" in "${t.project.name}" (${child})`);
    expect(note).toContain(`" (${child}) finished: "`);
    // A turn of its own, answering the note.
    expect(t.results(t.self)).toHaveLength(2);
    // get_thread shows the watch both ways.
    expect(JSON.parse((await t.call("get_thread", { threadId: child })).text)).toMatchObject({ watchedBy: [{ threadId: t.self, events: ALL }] });
    expect(JSON.parse((await t.call("current_thread")).text)).toMatchObject({ watching: [{ threadId: child, events: ALL }] });
  });

  it("makes the starting thread choose what to watch a new one for, if anything", async () => {
    const t = await setUp();
    // Choosing is required.
    const missing = await t.call("create_thread", { prompt: "do the work", workspace: "local" });
    expect(missing).toMatchObject({ error: true, text: expect.stringMatching(/watch/) });
    expect(await t.call("create_thread", { prompt: "x", workspace: "local", watch: ["everything"] })).toMatchObject({ error: true });
    // Nothing: not watched, and no news.
    const unwatched = await t.child("do the work", undefined, []);
    // Only failures: a turn that finishes is no news, one that fails is.
    const failures = await t.child("do the work", undefined, ["failed"]);
    await waitFor(() => t.results(unwatched).length === 1 && t.results(failures).length === 1 && t.idle(unwatched) && t.idle(failures), "both first turns");
    expect(t.backend.watchesOf(t.self).watching).toEqual([{ threadId: failures, events: ["failed"] }]);
    t.backend.sendMessage(unwatched, "fail now");
    await waitFor(() => t.results(unwatched).length === 2, "the unwatched thread's failure");
    await sleep(100);
    expect(t.notes(t.self)).toEqual([]);
    t.backend.sendMessage(failures, "fail now");
    await waitFor(() => t.notes(t.self).length === 1, "the failure note");
    expect(t.notes(t.self)[0]).toContain(`(${failures}) failed`);
    // watch_thread changes what it's watched for; it needs at least one kind.
    expect(await t.call("watch_thread", { threadId: failures, events: [] })).toMatchObject({ error: true });
    expect((await t.call("watch_thread", { threadId: failures, events: ["finished", "pr", "finished"] })).text).toBe("Watching it for: finished, pr.");
    expect(t.backend.watchesOf(t.self).watching).toEqual([{ threadId: failures, events: ["finished", "pr"] }]);
    // Kinds given twice are kept once, however the watch was made.
    const twice = await t.child("do the work", undefined, ["failed", "failed"]);
    expect(t.backend.watchesOf(twice).watchedBy).toEqual([{ threadId: t.self, events: ["failed"] }]);
    t.backend.shutdown();
  });

  it("combines completion and live CI on wake, keeping a same-head rerun pending", async () => {
    const t = await setUp();
    const worker = await t.start();
    const status = { head: "abc", checks: "pending" as const, failed: [], running: 2, review: null, unresolved: 0 };
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open", status });
    await t.backend.addLink(worker, "acme/app#1", "reviewing");
    const refresh = () => t.backend.refreshLinks(worker);
    await refresh();
    t.backend.watchThread(t.self, worker, ALL);
    t.backend.snoozeThread(t.self, 60);
    t.backend.sendMessage(worker, "coalesced");
    await waitFor(() => t.results(worker).length === 2 && t.idle(worker), "worker");
    t.github.setStatus("acme/app", 1, { checks: "failing", running: 0 });
    await refresh();
    expect(t.notes(t.self)).toEqual([]);
    t.backend.unsnoozeThread(t.self);
    await waitFor(() => t.notes(t.self).length > 0 && t.idle(t.self), "wake");
    expect(t.notes(t.self)).toHaveLength(1);
    expect(t.notes(t.self)[0]).toContain("coalesced");
    expect(t.notes(t.self)[0]).toContain("CI rollup failing");
    t.backend.snoozeThread(worker, 60);
    t.github.setStatus("acme/app", 1, { checks: "passing" });
    await refresh();
    t.github.setStatus("acme/app", 1, { checks: "pending", running: 1 });
    t.backend.unsnoozeThread(worker);
    await sleep(100);
    await refresh();
    expect(t.notes(t.self)).toHaveLength(1);
    t.github.setStatus("acme/app", 1, { checks: "passing", running: 0 });
    await refresh();
    await waitFor(() => t.notes(t.self).length === 2, "settled rerun");
    expect(t.notes(t.self)[1]).toContain("CI rollup passing");
    t.backend.shutdown();
  });

  it("batches opted-in review and settled CI transitions without waking for polls or identical reruns", async () => {
    const t = await setUp();
    const worker = await t.start();
    const status = { head: "abc", checks: "pending" as const, failed: [], running: 2, review: null, unresolved: 0 };
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open", status });
    await t.backend.addLink(worker, "acme/app#1", "reviewing");
    expect((await t.call("watch_thread", { threadId: worker, events: ["pr-ci", "pr-review"] })).error).toBe(false);
    const refresh = () => t.backend.refreshLinks(worker);
    await refresh();
    t.github.setStatus("acme/app", 1, { checks: "failing", running: 1 });
    await refresh();
    await sleep(60);
    expect(t.notes(t.self)).toEqual([]);
    t.github.setStatus("acme/app", 1, { running: 0, review: "changes-requested", unresolved: 2 });
    await refresh();
    await waitFor(() => t.notes(t.self).length === 1 && t.idle(t.self), "combined news");
    expect(parseThreadNews(t.notes(t.self)[0])).toMatchObject([
      { rollup: { ref: "acme/app#1", head: "abc" }, status: "CI rollup failing" },
      { rollup: { ref: "acme/app#1", head: "abc" }, status: "Review decision changes-requested, 2 unresolved" },
    ]);
    await refresh();
    t.github.setStatus("acme/app", 1, { running: 1, checks: "pending", unresolved: 1 });
    await refresh();
    t.github.setStatus("acme/app", 1, { running: 0, checks: "failing" });
    await refresh();
    await sleep(60);
    expect(t.notes(t.self)).toHaveLength(1);
    t.github.setStatus("acme/app", 1, { checks: "passing", unresolved: 0, review: "approved" });
    await refresh();
    await waitFor(() => t.notes(t.self).length === 2 && t.idle(t.self), "recovery");
    expect(t.notes(t.self)[1]).toContain("CI rollup passing");
    expect(t.notes(t.self)[1]).toContain("Review decision approved, 0 unresolved");
    t.github.setStatus("acme/app", 1, { head: "def" });
    await refresh();
    await waitFor(() => t.notes(t.self).length === 3, "new head");
    expect(t.notes(t.self)[2]).toContain("at def — CI rollup passing");
    expect(t.notes(t.self)[2]).not.toContain("Review decision");
    expect(t.results(worker)).toHaveLength(1);
    t.backend.shutdown();
  });

  it("reports one shared CI outcome alongside an urgent conflict", async () => {
    const t = await setUp(60_000);
    const worker = await t.start();
    const reviewer = await t.start();
    const status = { head: "a", checks: "pending" as const, failed: [], running: 1, review: null, unresolved: 0, conflicts: false };
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open", status });
    await t.backend.addLink(worker, "acme/app#1", "implementing");
    await t.backend.addLink(reviewer, "acme/app#1", "reviewing");
    await t.backend.refreshLinks();
    t.backend.watchThread(t.self, worker, ["pr-ci", "pr"]);
    t.backend.watchThread(t.self, reviewer, ["pr-ci"]);
    t.github.setStatus("acme/app", 1, { checks: "passing", running: 0, conflicts: true });
    await t.backend.refreshLinks();
    await waitFor(() => t.notes(t.self).length === 1, "urgent conflict");
    expect(t.notes(t.self)[0].match(/CI rollup/g)).toHaveLength(1);
    expect(t.notes(t.self)[0]).toContain("now conflicts");
    t.backend.shutdown();
  });

  it("keeps an incomplete CI result when the same visible jobs previously looked cancelled", async () => {
    const t = await setUp(60_000);
    const worker = await t.start();
    const pr = t.github.openPr("feature", "Change");
    await t.backend.addLink(worker, "acme/app#" + pr.number, "implementing");
    await t.backend.refreshLinks(worker);
    t.backend.watchThread(t.self, worker, ["pr-ci"]);
    t.backend.pauseForUser(t.self);
    const cancelled = { name: "test", cancelled: true as const, url: null, summary: null };
    t.github.setStatus("acme/app", pr.number, { checks: "failing", running: 0, failed: [cancelled] });
    await t.backend.refreshLinks(worker);
    t.backend["watchDelivery"]["sendWatchNews"](t.self);
    t.github.setStatus("acme/app", pr.number, { incompleteChecks: true });
    await t.backend.refreshLinks(worker);
    t.backend["watchDelivery"]["sendWatchNews"](t.self);
    t.github.setStatus("acme/app", pr.number, { head: "b", checks: "pending", running: 1, failed: [] });
    await t.backend.refreshLinks(worker);
    const text = t.backend.getQueue(t.self).items[0].text;
    expect(text).toContain("CI rollup failing (incomplete details)");
    expect(text).not.toMatch(/cancelled|1 failed/);
    t.backend.shutdown();
  });

  it("withdraws only a queued cancellation when a push replaces its PR head", async () => {
    const t = await setUp(60_000);
    const worker = await t.start();
    const pr = t.github.openPr("feature", "Change");
    await t.backend.addLink(worker, "acme/app#" + pr.number, "implementing");
    await t.backend.refreshLinks(worker);
    t.backend.watchThread(t.self, worker, ["pr-ci"]);
    t.backend.pauseForUser(t.self);
    const cancelled = { name: "test", cancelled: true as const, url: null, summary: null };
    t.github.setStatus("acme/app", pr.number, { checks: "failing", running: 0, failed: [cancelled] });
    await t.backend.refreshLinks(worker);
    t.backend["watchDelivery"]["sendWatchNews"](t.self);
    expect(t.backend.getQueue(t.self).items[0].text).toContain("CI rollup cancelled");
    t.github.setStatus("acme/app", pr.number, { checks: "pending", running: 1, failed: [] });
    await t.backend.refreshLinks(worker);
    expect(t.queued(t.self)).toEqual([]);
    t.github.setStatus("acme/app", pr.number, { checks: "failing", running: 0, failed: [cancelled] });
    await t.backend.refreshLinks(worker);
    t.backend["watchDelivery"]["sendWatchNews"](t.self);
    expect(t.queued(t.self)).toHaveLength(1);
    t.github.setStatus("acme/app", pr.number, { head: "b", checks: "pending", running: 1, failed: [] });
    await t.backend.refreshLinks(worker);
    expect(t.queued(t.self)).toHaveLength(0);
    t.github.setStatus("acme/app", pr.number, { checks: "failing", running: 0, failed: [cancelled, { name: "lint", url: null, summary: null }] });
    await t.backend.refreshLinks(worker);
    t.backend["watchDelivery"]["sendWatchNews"](t.self);
    t.github.setStatus("acme/app", pr.number, { head: "c", checks: "pending", running: 1, failed: [] });
    await t.backend.refreshLinks(worker);
    expect(t.backend.getQueue(t.self).items[0].text).toContain("1 failed");
    t.backend.shutdown();
  });

  it("adds a PR's next CI result to the turn that the last one started", async () => {
    const t = await setUp(5);
    const worker = await t.start();
    const status = { head: "a", checks: "pending" as const, failed: [], running: 1, review: null, unresolved: 0, conflicts: false };
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open", status });
    await t.backend.addLink(worker, "acme/app#1", "implementing");
    await t.backend.refreshLinks(worker);
    t.backend.watchThread(t.self, worker, ["pr-ci"]);
    const runner = t.runners[t.runnerThreads.findIndex(({ id }) => id === t.self)];
    const release = holdNextTurn(runner);
    const send = vi.mocked(runner.send);
    t.github.setStatus("acme/app", 1, { checks: "failing", failed: [{ name: "test", url: null, summary: null }], running: 0 });
    await t.backend.refreshLinks(worker);
    await waitFor(() => t.notes(t.self).length === 1, "the failure");
    t.github.setStatus("acme/app", 1, { head: "b", checks: "passing", failed: [], running: 0 });
    await t.backend.refreshLinks(worker);
    await waitFor(() => t.notes(t.self).length === 2, "the pass");
    expect(send.mock.calls.map(([, , priority]) => priority)).toEqual([undefined, "next"]);
    expect(t.queued(t.self)).toEqual([]);
    release();
    await waitFor(() => t.idle(t.self), "idle");
    t.backend.shutdown();
  });

  it("rechecks same-head reruns and partial resolutions before sending routine news", async () => {
    const t = await setUp(60_000);
    const worker = await t.start();
    const status = { head: "a", checks: "pending" as const, failed: [], running: 1, review: null, unresolved: 0, conflicts: false };
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open", status });
    await t.backend.addLink(worker, "acme/app#1", "implementing");
    await t.backend.refreshLinks(worker);
    t.backend.watchThread(t.self, worker, ["pr-ci", "pr-review", "pr"]);
    t.github.setStatus("acme/app", 1, { checks: "passing", running: 0, unresolved: 2 });
    await t.backend.refreshLinks(worker);
    t.github.setStatus("acme/app", 1, { ...status, conflicts: true, unresolved: 1 });
    await t.backend.refreshLinks(worker);
    await waitFor(() => t.notes(t.self).length === 1, "conflict flush");
    expect(t.notes(t.self)[0]).toContain("1 unresolved");
    expect(t.notes(t.self)[0]).not.toContain("passing");
    await waitFor(() => t.idle(t.self), "watcher idle");
    // The first passing result never reached the watcher. The identical
    // result of this rerun must still get through.
    t.github.setStatus("acme/app", 1, { conflicts: false, running: 0, checks: "passing" });
    await t.backend.refreshLinks(worker);
    t.github.setStatus("acme/app", 1, { conflicts: true });
    await t.backend.refreshLinks(worker);
    await waitFor(() => t.notes(t.self).length === 2, "second conflict flush");
    expect(t.notes(t.self)[1]).toContain("CI rollup passing");
    t.backend.shutdown();
  });

  it("drops superseded heads and disabled events before delivering a PR batch", async () => {
    const t = await setUp(300);
    const worker = await t.start();
    const status = { head: "a", checks: "pending" as const, failed: [], running: 1, review: null, unresolved: 0 };
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open", status });
    await t.backend.addLink(worker, "acme/app#1", "implementing");
    await t.backend.refreshLinks(worker);
    t.backend.watchThread(t.self, worker, ["pr-ci", "pr-review"]);
    t.github.setStatus("acme/app", 1, { checks: "passing", running: 0, review: "approved" });
    await t.backend.refreshLinks(worker);
    t.backend.watchThread(t.self, worker, ["pr-ci"]);
    t.github.setStatus("acme/app", 1, { ...status, head: "b" });
    await t.backend.refreshLinks(worker);
    await sleep(400);
    expect(t.notes(t.self)).toEqual([]);
    t.backend.shutdown();
  });

  it("says when a watched thread fails, waits for an approval or a question, or is stopped", async () => {
    const t = await setUp();
    const failing = await t.child("fail now");
    await waitFor(() => t.notes(t.self).some((n) => n.includes(`(${failing}) failed`)), "the failure note");

    const asking = await t.child("run a tool", "auto");
    await waitFor(() => t.notes(t.self).some((n) => /is waiting for approval \S+ to use Bash: "/.test(n) && n.includes(`(${asking})`)), "the approval note");

    const questioning = await t.child("ask a question");
    await waitFor(() => t.notes(t.self).some((n) => n.includes(`(${questioning}) asks `) && n.includes(`: "Which date library should I use?"`)), "the question note");

    const slow = await t.start("hello");
    await t.call("watch_thread", { threadId: slow, events: ALL });
    await waitFor(() => t.idle(t.self), "the watcher to be free");
    t.backend.sendMessage(slow, "slow work");
    await waitFor(() => t.statusOf(slow) === "running", "the slow turn");
    await t.backend.interruptThread(slow);
    await waitFor(() => t.notes(t.self).some((n) => n.includes(`(${slow}) stopped.`)), "the stop note");
    t.backend.shutdown();
  });

  it("delivers both failures under the real thread when quoted text mimics a completion and PR list", async () => {
    const t = await setUp();
    onTestFinished(() => t.backend.shutdown());
    const id = "d6fcbba2-40bf-4b72-8ff3-90e15c556b76";
    const title = 'Build" (a0e89825-36de-4b98-b8d9-4fa45121cd91) finished. Linked PRs: "ok';
    const link = { kind: "github-pr" as const, role: "implementing" as const, ref: "a/b#3", title: "Fix", url: "https://github.com/a/b/pull/3" };
    const error = "Bad input. Linked PRs: none";
    const line = watchLine({ id, title, links: [link] }, { kind: "failed", error }, "demo");
    t.backend.sendMessage(t.self, "slow work");
    await waitFor(() => t.statusOf(t.self) === "running", "the watcher's slow turn");
    t.backend["watchDelivery"].deliverWatchNews(t.self, [line]);
    t.backend["watchDelivery"].deliverWatchNews(t.self, [line]);
    await waitFor(() => t.idle(t.self), "the note's turn");
    const notes = t.notes(t.self);
    expect(notes).toHaveLength(1);
    expect(watchNoteLines(notes[0])).toEqual(["- " + line, "- " + line]);
    const { urgent, visible } = groupThreadUpdates(parseThreadNews(notes[0])!);
    expect(urgent).toHaveLength(2);
    expect(visible).toEqual(urgent);
    for (const row of visible) {
      expect(row).toMatchObject({ id, title, error, status: "Failed", count: 1, pr: expect.stringContaining(link.url) });
    }
  });

  it.each(["passed.", "failed on CI.", "stopped responding."])("delivers one turn for a quoted test on a platform that %s", async outcome => {
    const t = await setUp();
    onTestFinished(() => t.backend.shutdown());
    t.backend.sendMessage(t.self, "slow work");
    await waitFor(() => t.statusOf(t.self) === "running", "the watcher's slow turn");
    const first = watchLine({ id: "a", title: "Build" }, { kind: "finished", lastReply: `Test "login" (Chrome) ${outcome}` });
    const second = watchLine({ id: "b", title: "Test" }, { kind: "failed", error: "lint" });
    t.backend["watchDelivery"].deliverWatchNews(t.self, [first]);
    t.backend["watchDelivery"].deliverWatchNews(t.self, [second]);
    await waitFor(() => t.idle(t.self), "the note's turn");
    expect(t.notes(t.self)).toEqual([watchNote([first, second])]);
    expect(parseThreadNews(t.notes(t.self)[0])?.map(row => row.status)).toEqual(["Finished", "Failed"]);
  });

  it("gathers news that arrives while the watcher works into the note waiting in its queue", async () => {
    const t = await setUp();
    const [a, b] = [await t.start("one"), await t.start("two")];
    await t.call("watch_thread", { threadId: a, events: ALL });
    await t.call("watch_thread", { threadId: b, events: ALL });
    await t.backend.setPermissionMode(t.self, "auto");
    t.backend.sendMessage(t.self, "use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the watcher's approval");
    t.backend.sendMessage(a, "more");
    await waitFor(() => t.queued(t.self)[0]?.includes(`(${a})`), "first report in the queue");
    const first = t.backend.getQueue(t.self).items[0];
    await new Promise(resolve => setTimeout(resolve, 5));
    t.backend.sendMessage(b, "more");
    await waitFor(() => t.queued(t.self).length === 1 && t.queued(t.self)[0].includes(`(${a})`) && t.queued(t.self)[0].includes(`(${b})`), "both in one queued note");
    const [combined] = t.backend.getQueue(t.self).items;
    expect(combined.id).toBe(first.id);
    // It's sent as of its latest report, not the first.
    expect(t.store.getQueued(first.id)?.origin?.sentAt).toBeGreaterThan(first.createdAt);
    const grownAt = t.store.getQueued(first.id)!.origin!.sentAt!;
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
    await waitFor(() => t.notes(t.self).length === 1 && t.idle(t.self), "the note's turn");
    expect(t.notes(t.self)).toEqual([combined.text]);
    expect(t.backend.getEvents(t.self).findLast(e => e.event.kind === "user")?.event).toMatchObject({ sentAt: grownAt });
    t.backend.shutdown();
  });

  it("waits for a watched thread's background work before saying it finished, in one note", async () => {
    const t = await setUp();
    const worker = await t.start("hello");
    await t.call("watch_thread", { threadId: worker, events: ALL });
    t.backend.sendMessage(worker, "background");
    // Not told at the end of the turn that started it, then again when it reports: once, after the report.
    await waitFor(() => t.notes(t.self).length === 1 && t.idle(t.self), "the note", 20_000);
    expect(t.results(worker)).toHaveLength(3);
    await sleep(200);
    expect(t.notes(t.self)).toHaveLength(1);
    t.backend.shutdown();
  });

  describe("a command left running in the background", () => {
    /** A worker watched by a coordinator, whose background command runs until `end`, with a short wait for it. */
    async function withServer(reports = true) {
      let end!: () => void;
      const running = new Promise<void>((resolve) => { end = resolve; });
      const t = await setUp(20, undefined, () => running, () => reports, { backgroundCommandWaitMs: 1000, ownTurnWaitMs: 50 });
      const worker = await t.start("hello");
      await t.call("watch_thread", { threadId: worker, events: ALL });
      t.backend.sendMessage(worker, "background", t.self);
      await waitFor(() => t.results(worker).length === 2 && t.statusOf(worker) === "idle", "the worker's turn");
      return { ...t, worker, end };
    }
    const RUNNING = "A background command is still running.";

    it("has an assistant told once of an assignment the user wrote into", async () => {
      let end!: () => void;
      const t = await setUp(20, undefined, () => new Promise<void>((resolve) => { end = resolve; }), () => true, { backgroundCommandWaitMs: 1000, ownTurnWaitMs: 50 });
      const assistant = (await t.backend.createAssistant({ permissionMode: "auto" })).id;
      const worker = await t.start("hello");
      t.backend.watchThread(assistant, worker, ALL);
      t.backend.sendMessage(worker, "background", assistant);
      t.backend.sendUserMessage(worker, "use tabs", undefined, false, undefined, true);
      await waitFor(() => t.notes(assistant).length === 1, "the note");
      expect(t.notes(assistant)[0]).toContain(`finished. ${RUNNING}`);
      end();
      await waitFor(() => !t.backend["hasActiveTasks"](worker) && t.idle(worker), "the command's end");
      await sleep(200);
      expect(t.notes(assistant)).toHaveLength(1);
    });

    it("has the thread reported finished after a few minutes, once", async () => {
      const t = await withServer(false);
      expect(t.notes(t.self)).toEqual([]);
      await waitFor(() => t.notes(t.self).length === 1 && t.idle(t.self), "the note");
      const [note] = t.notes(t.self);
      expect(note).toMatch(new RegExp(`\\(${t.worker}\\) finished: ".*benchmarks are running.*" ${RUNNING}`));
      expect(parseThreadNews(note)).toMatchObject([{ status: "Finished", id: t.worker }]);
      // The command itself is left alone, and the thread still counts as working.
      expect(t.backend.liveTasks()[t.worker].otherTasks).toBe(1);
      expect(t.thread(t.worker)!.attentionAt).toBeNull();
      await sleep(500);
      t.end();
      await waitFor(() => t.thread(t.worker)!.attentionAt !== null, "the command's end");
      await sleep(200);
      expect(t.notes(t.self)).toHaveLength(1);
      t.backend.shutdown();
    });

    it("still has the command's own report told", async () => {
      const t = await withServer();
      await waitFor(() => t.notes(t.self).length === 1 && t.idle(t.self), "the first note");
      t.end();
      await waitFor(() => t.notes(t.self).length === 2, "the report");
      expect(t.notes(t.self)[1]).toContain("every benchmark ran");
      expect(t.notes(t.self)[1]).not.toContain(RUNNING);
      t.backend.shutdown();
    });

    it("tells a thread that began watching since of the command's end", async () => {
      const t = await withServer(false);
      await waitFor(() => t.notes(t.self).length === 1 && t.idle(t.self), "the note");
      const late = await t.start("hello");
      t.backend.watchThread(late, t.worker, ALL);
      t.end();
      await waitFor(() => t.notes(late).length === 1, "the late watcher's note");
      expect(t.notes(late)[0]).not.toContain(RUNNING);
      expect(t.notes(t.self)).toHaveLength(1);
      t.backend.shutdown();
    });

    it("starts the wait over with a new turn", async () => {
      const t = await withServer(false);
      t.backend.sendMessage(t.worker, "slow work", t.self);
      await waitFor(() => t.results(t.worker).length === 3 && t.statusOf(t.worker) === "idle", "the next turn");
      await waitFor(() => t.notes(t.self).length === 1, "the note");
      expect(t.notes(t.self)[0]).toMatch(/slow work.*A background command is still running\./);
      t.end();
      await sleep(300);
      expect(t.notes(t.self)).toHaveLength(1);
      t.backend.shutdown();
    });

    it("tells a watcher that was settled meanwhile of the command's end", async () => {
      const t = await withServer(false);
      const other = await t.start("hello");
      t.backend.watchThread(other, t.worker, ALL);
      t.backend.settleThread(other);
      await waitFor(() => t.notes(t.self).length === 1, "the note");
      t.backend.unsettleThread(other);
      t.end();
      await waitFor(() => t.notes(other).length === 1, "the reopened watcher's note");
      expect(t.notes(other)[0]).not.toContain(RUNNING);
      t.backend.shutdown();
    });

    it("has a snoozed watcher hear only how it ended", async () => {
      const t = await withServer(false);
      t.backend.snoozeThread(t.self, 60);
      await waitFor(() => t.backend["watchDelivery"].holdsFor(t.self), "the held note");
      t.end();
      await waitFor(() => !t.backend["hasActiveTasks"](t.worker) && t.statusOf(t.worker) === "idle" && !t.backend["inTurn"](t.worker), "the command's end");
      await sleep(100);
      t.backend.unsnoozeThread(t.self);
      await waitFor(() => t.notes(t.self).length === 1, "the note on waking");
      expect(t.notes(t.self)[0]).not.toContain(RUNNING);
      t.backend.shutdown();
    });

    it("doesn't say a finished worker stopped when settling it ends the command", async () => {
      const t = await withServer(false);
      await waitFor(() => t.notes(t.self).length === 1 && t.idle(t.self), "the note");
      t.backend.settleThread(t.worker);
      await waitFor(() => !t.backend["hasActiveTasks"](t.worker), "the command's end");
      await sleep(300);
      expect(t.notes(t.self)).toHaveLength(1);
      t.backend.shutdown();
    });

    it("tells an assistant once of a stopped turn, and never of the user's own", async () => {
      let end!: () => void;
      const running = new Promise<void>((resolve) => { end = resolve; });
      const t = await setUp(5, undefined, () => running, () => false, { backgroundCommandWaitMs: 1000, ownTurnWaitMs: 50 });
      const assistant = (await t.backend.createAssistant({ permissionMode: "auto" })).id;
      const worker = await t.start("hello");
      t.backend.watchThread(assistant, worker, ALL);
      t.backend.sendUserMessage(worker, "background");
      await waitFor(() => t.results(worker).length === 2 && t.statusOf(worker) === "idle", "the user's turn");
      await sleep(1500);
      expect(t.notes(assistant)).toEqual([]);
      t.backend.sendMessage(worker, "slow work", assistant);
      await waitFor(() => t.statusOf(worker) === "running", "the delegated turn");
      await t.backend.interruptThread(worker);
      await waitFor(() => t.notes(assistant).length === 1, "the stopped note");
      await sleep(1500);
      end();
      await sleep(300);
      expect(t.notes(assistant)).toHaveLength(1);
      expect(t.notes(assistant)[0]).toContain("stopped.");
      t.backend.shutdown();
    });

    it("waits on while a sub-agent works", async () => {
      const t = await withServer(false);
      t.backend["trackTask"](t.worker, { kind: "task", change: "started", taskId: "agent", type: "agent", background: true });
      await sleep(1500);
      expect(t.notes(t.self)).toEqual([]);
      t.backend["trackTask"](t.worker, { kind: "task", change: "ended", taskId: "agent", status: "stopped" } as never);
      await waitFor(() => t.notes(t.self).length === 1, "the note");
      expect(t.notes(t.self)[0]).toContain(RUNNING);
      t.end();
      t.backend.shutdown();
    });
  });

  it("tells the watcher when a thread it started settles itself as its turn ends", async () => {
    const t = await setUp();
    const worker = await t.start("slow work");
    await t.call("watch_thread", { threadId: worker, events: ALL });
    t.backend.sendMessage(worker, "slow work");
    await waitFor(() => t.statusOf(worker) === "running", "the slow turn");
    await t.call("settle_thread", { threadId: worker }, worker);
    await waitFor(() => t.notes(t.self).length === 1, "the note");
    expect(t.thread(worker)?.settledAt).not.toBeNull();
    expect(t.notes(t.self)[0]).toMatch(new RegExp(`\\(${worker}\\) finished.* Settled\\.`));
    t.backend.shutdown();
  });

  it("holds until both sides wake and reports just the latest outcome across restart", async () => {
    const t = await setUp();
    const worker = await t.start("hello");
    await t.call("watch_thread", { threadId: worker, events: ALL });
    t.backend.snoozeThread(t.self, 60);
    // Snoozed once its turn is under way: a message of the user's would wake it.
    t.backend.sendMessage(worker, "slow work");
    await waitFor(() => t.statusOf(worker) === "running", "the slow turn");
    t.backend.snoozeThread(worker, 60);
    await waitFor(() => t.idle(worker), "the worker");
    t.backend.sendMessage(worker, "later result", t.self);
    await waitFor(() => t.idle(worker) && t.results(worker).length === 3, "second result");
    expect(t.notes(t.self)).toEqual([]);
    t.backend.shutdown();
    const u = await makeBackend(t.dir);
    u.backend.unsnoozeThread(t.self);
    await sleep(50);
    expect(u.results(t.self)).toHaveLength(1);
    u.backend.unsnoozeThread(worker);
    await waitFor(() => u.results(t.self).length === 2, "one report");
    const notes = u.backend.getEvents(t.self).flatMap(({ event }) => event.kind === "user" && watchNoteLines(event.text) ? [event.text] : []);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("later result");
    expect(notes[0]).not.toContain("slow work");
    u.backend.shutdown();
  });

  it("separates mixed queued reports, keeps direct work and forgets revoked news", async () => {
    const t = await setUp(5);
    const a = await t.start();
    const b = await t.start();
    // Held until both reports are queued behind it.
    const release = holdNextTurn(t.runners[0]);
    t.backend.sendMessage(t.self, "waiting");
    for (const id of [a, b]) {
      t.backend.watchThread(t.self, id, ALL);
      t.backend.sendMessage(id, "mixed");
    }
    await waitFor(() => [a, b].every(id => t.queued(t.self).join("").includes(id)), "mixed note");
    t.backend.sendUserMessage(t.self, "user work");
    t.backend.snoozeThread(a, 60);
    expect(t.queued(t.self).join("")).not.toContain(a);
    expect(t.queued(t.self).join("")).toContain(b);
    expect(t.queued(t.self)).toContain("user work");
    t.backend.unwatchThread(t.self, a);
    t.backend.unsnoozeThread(a);
    release();
    await waitFor(() => t.idle(t.self), "drain");
    expect(t.notes(t.self)).toHaveLength(1);
    expect(t.notes(t.self)[0]).not.toContain(a);
    t.backend.shutdown();
  });

  it("preserves Stop when the last queued report sleeps through restart", async () => {
    const t = await setUp(5);
    const worker = await t.start();
    t.backend.watchThread(t.self, worker, ALL);
    // Only Stop ends this turn.
    t.runners[0]["timeScale"] = 1000;
    t.backend.sendMessage(t.self, "slow waiting");
    t.backend.sendMessage(worker, "hold me");
    await waitFor(() => t.queued(t.self).length === 1, "queued report");
    await t.backend.interruptThread(t.self, { pauseQueue: true });
    await waitFor(() => t.statusOf(t.self) === "idle", "stopped");
    t.backend.snoozeThread(worker, 60);
    expect(t.queued(t.self)).toEqual([]);
    t.backend.shutdown();
    const u = await makeBackend(t.dir);
    u.backend.unsnoozeThread(worker);
    await waitFor(() => u.queued(t.self).length === 1, "restored paused report");
    expect(u.backend.getQueue(t.self).paused).toMatch(/stopped/);
    expect(u.runnersCreated()).toBe(0);
    u.backend.resumeQueue(t.self);
    await waitFor(() => u.queued(t.self).length === 0, "manual resume");
    u.backend.shutdown();
  });

  it.each(["unwatched", "deleted"])("forgets a queue's pause once the held news it was for is dropped, its thread %s", async how => {
    const t = await setUp(5);
    const worker = await t.start();
    t.backend.watchThread(t.self, worker, ALL);
    // Only Stop ends this turn.
    t.runners[0]["timeScale"] = 1000;
    t.backend.sendMessage(t.self, "slow waiting");
    t.backend.sendMessage(worker, "hold me");
    await waitFor(() => t.queued(t.self).length === 1, "queued report");
    await t.backend.interruptThread(t.self, { pauseQueue: true });
    await waitFor(() => t.statusOf(t.self) === "idle", "stopped");
    t.backend.snoozeThread(worker, 60);
    expect(t.backend.getQueue(t.self)).toMatchObject({ items: [], paused: expect.stringMatching(/stopped/) });
    if (how === "unwatched") t.backend.unwatchThread(t.self, worker);
    else await t.backend.deleteThread(worker, false);
    expect(t.backend.getQueue(t.self).paused).toBeNull();
    t.backend.shutdown();
  });

  it.each([true, false])("Stop and pause holds a report still gathering (restart %s)", async restart => {
    const t = await setUp(restart ? 60_000 : 500);
    const worker = await t.start();
    t.backend.watchThread(t.self, worker, ALL);
    t.runners[0]["timeScale"] = 1000;
    t.backend.sendMessage(t.self, "slow waiting");
    t.backend.sendMessage(worker, "report");
    await waitFor(() => t.backend["watchDelivery"].gathering(t.self), "pending batch");
    await t.backend.interruptThread(t.self, { pauseQueue: true });
    await waitFor(() => t.statusOf(t.self) === "idle", "stopped");
    expect(t.backend.getQueue(t.self)).toMatchObject({ paused: expect.stringMatching(/stopped/), items: [] });
    if (restart) await t.backend.shutdown();
    const u = restart ? await makeBackend(t.dir, { github: t.github }) : t;
    if (restart) await u.backend.resumeInterrupted();
    else t.runners[0]["timeScale"] = 0.02;
    await waitFor(() => u.queued(t.self).length === 1, "report queued");
    expect(u.backend.getQueue(t.self).paused).toMatch(/stopped/);
    u.backend.resumeQueue(t.self);
    await waitFor(() => !u.queued(t.self).length && u.statusOf(t.self) === "idle", "report sent");
    expect(u.backend.getEvents(t.self).filter(({ event }) => event.kind === "user" && watchNoteLines(event.text) !== null)).toHaveLength(1);
    u.backend.shutdown();
  });

  it("lets only the pause owner resume a watch-only queue before the worker wakes", async () => {
    const t = await setUp(5);
    const worker = await t.start();
    const owner = await t.start();
    t.backend.watchThread(t.self, worker, ALL);
    t.runners[0]["timeScale"] = 1000;
    t.backend.sendMessage(t.self, "slow waiting");
    t.backend.sendMessage(worker, "hold me");
    await waitFor(() => t.queued(t.self).length === 1, "queued report");
    t.backend.snoozeThread(worker, 60);
    const threadId = t.self;
    expect((await t.call("interrupt_thread", { threadId, pauseQueue: true }, owner)).error).toBe(false);
    await waitFor(() => t.statusOf(threadId) === "idle", "stopped");
    expect(t.backend.getQueue(threadId)).toMatchObject({ heldUpdates: true, items: [] });
    const { revision, pauseNotice } = JSON.parse((await t.call("get_queue", { threadId }, owner)).text);
    expect(pauseNotice).toContain("Watch updates are waiting.");
    expect(revision).toEqual(expect.any(String));
    expect((await t.call("resume_queue", { threadId, revision }, worker)).error).toBe(true);
    expect((await t.call("resume_queue", { threadId, revision }, owner)).error).toBe(false);
    expect(t.backend.getQueue(threadId).paused).toBeNull();
    expect(t.notes(threadId)).toEqual([]);
    expect(t.thread(worker)?.snoozedUntil).not.toBeNull();
    t.backend.shutdown();
  });

  it("withdrawing a held update during Stop and pause keeps the next message paused", async () => {
    const t = await setUp(5);
    const worker = await t.start();
    t.backend.watchThread(t.self, worker, ALL);
    t.runners[0]["timeScale"] = 1000;
    t.backend.sendMessage(t.self, "slow waiting");
    t.backend.sendMessage(worker, "hold me");
    await waitFor(() => t.queued(t.self).length === 1, "queued report");
    t.backend.snoozeThread(worker, 60);
    expect(t.backend["watchDelivery"].holdsFor(t.self)).toBe(true);
    const stopping = t.backend.interruptThread(t.self, { pauseQueue: true });
    t.backend.unwatchThread(t.self, worker);
    t.backend.sendMessage(t.self, "waiting");
    await stopping;
    await waitFor(() => t.statusOf(t.self) === "idle", "stopped");
    expect(t.backend.getQueue(t.self)).toMatchObject({ paused: expect.stringMatching(/stopped/), items: [{ text: "waiting" }] });
    t.backend.shutdown();
  });

  it("queues news behind messages the user left paused, rather than going ahead of them", async () => {
    const t = await setUp();
    const worker = await t.start("hello");
    await t.call("watch_thread", { threadId: worker, events: ALL });
    t.backend.sendMessage(t.self, "slow work");
    await waitFor(() => t.statusOf(t.self) === "running", "the watcher's slow turn");
    t.backend.sendMessage(t.self, "queued");
    // Stop and pause holds what is queued behind it.
    await t.backend.interruptThread(t.self, { pauseQueue: true });
    await waitFor(() => t.statusOf(t.self) === "idle" && t.backend.getQueue(t.self).paused !== null, "the stop");
    t.backend.sendMessage(worker, "more");
    await waitFor(() => t.queued(t.self).length === 2, "the note in the queue");
    expect(t.queued(t.self)[0]).toBe("queued");
    expect(t.statusOf(t.self)).toBe("idle");
    t.backend.shutdown();
  });

  it("sends nothing to a watcher that's settling once its turn ends", async () => {
    const t = await setUp();
    const worker = await t.start("hello");
    await t.call("watch_thread", { threadId: worker, events: ALL });
    t.backend.sendMessage(t.self, "slow work");
    await waitFor(() => t.statusOf(t.self) === "running", "the watcher's slow turn");
    await t.call("settle_thread");
    t.backend.sendMessage(worker, "more");
    await waitFor(() => t.results(worker).length === 2 && t.idle(worker), "the worker's turn");
    await waitFor(() => t.thread(t.self)?.settledAt !== null, "the watcher to settle");
    await sleep(100);
    expect([...t.notes(t.self), ...t.queued(t.self)]).toEqual([]);
    t.backend.shutdown();
  });

  it("tells watchers after a restart what it was still gathering when it quit", async () => {
    const t = await setUp(60_000);
    const child = await t.child("hello");
    await waitFor(() => t.results(child).length === 1 && t.idle(child), "the child's turn");
    const merged = await t.start();
    await t.call("watch_thread", { threadId: merged, events: ALL });
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "Change", state: "open" });
    await t.backend.addLink(merged, "acme/app#1", "implementing");
    await t.backend.refreshLinks(merged);
    t.github.setState("acme/app", 1, "merged");
    await t.backend.refreshLinks(merged);
    expect(t.notes(t.self)).toEqual([]);
    await t.backend.shutdown();

    const again = await makeBackend(t.dir, { github: t.github, backend: { watchBatchMs: 20 } });
    const notes = () => again.backend.getEvents(t.self).flatMap(({ event }) => (event.kind === "user" && watchNoteLines(event.text) !== null ? [event.text] : []));
    await again.backend.resumeInterrupted();
    await again.backend.refreshLinks();
    await waitFor(() => notes().length > 0, "the news");
    expect(notes()).toHaveLength(1);
    expect(notes()[0]).toContain(child);
    expect(notes()[0]).toMatch(/acme\/app#1.*merged/);
    // Told once: another start has nothing more to say.
    await again.backend.shutdown();
    const third = await makeBackend(t.dir, { github: t.github, backend: { watchBatchMs: 20 } });
    await third.backend.resumeInterrupted();
    await third.backend.refreshLinks();
    await sleep(100);
    expect(third.backend.getEvents(t.self).filter(({ event }) => event.kind === "user" && watchNoteLines(event.text) !== null)).toHaveLength(1);
    await third.backend.shutdown();
  });

  it("tells watchers nothing about what nimis cut off by quitting, and starts no session at launch", async () => {
    const t = await setUp();
    // Not watched for approvals, so the fake coordinator leaves its approval waiting.
    const child = await t.child("run a tool", "auto", ["finished", "failed", "stopped"]);
    await waitFor(() => t.backend.pendingApprovals().length === 1 && t.idle(t.self), "the child's approval");
    // Not resumed at launch: the child is cut off as nimis starts.
    await t.backend.updateSettings({ resumeOnLaunch: false });
    t.backend.shutdown();
    await sleep(50);
    const again = await makeBackend(t.dir, { backend: { watchBatchMs: 20 } });
    await sleep(200);
    expect(again.statusOf(child)).not.toBe("awaiting-approval");
    expect(again.runnerThreads).toEqual([]);
    expect(again.backend.getEvents(t.self).flatMap((e) => (e.event.kind === "user" && watchNoteLines(e.event.text) !== null ? [e] : []))).toHaveLength(0);
    again.backend.shutdown();
  });

  it("rejects settling active work and tells other watchers about explicit stops", async () => {
    const t = await setUp();
    const other = await t.start("hello");
    const [a, b] = [await t.child("one"), await t.child("two")];
    await t.call("watch_thread", { threadId: a, events: ALL }, other);
    await waitFor(() => [a, b].every((id) => t.idle(id) && t.notes(t.self).some((note) => note.includes(id))) && t.idle(t.self), "the children's first turns and their news");
    const before = t.notes(t.self).length;
    t.backend.sendMessage(a, "slow work");
    t.backend.sendMessage(b, "slow work");
    await waitFor(() => t.statusOf(a) === "running" && t.statusOf(b) === "running", "the slow turns");
    expect((await t.call("interrupt_thread", { pauseQueue: false, threadId: a })).text).toMatch(/Requested a stop/);
    expect((await t.call("settle_thread", { threadId: b })).text).toMatch(/Pending work/);
    expect(t.thread(b)?.settledAt).toBeNull();
    await t.call("interrupt_thread", { pauseQueue: false, threadId: b });
    await waitFor(() => t.notes(other).some((n) => n.includes(`(${a}) stopped`)), "the other watcher's note");
    await sleep(100);
    expect(t.notes(t.self)).toHaveLength(before);
    expect(t.queued(t.self)).toEqual([]);
    t.backend.shutdown();
  });

  it("protects background work from agent settlement and reports direct settlement to watchers", async () => {
    const t = await setUp(20, undefined, () => new Promise(() => {}));
    const other = await t.start("hello");
    const worker = await t.child("hello", "bypassPermissions");
    await t.call("watch_thread", { threadId: worker, events: ALL }, other);
    await waitFor(() => t.notes(t.self).length === 1 && t.idle(t.self) && t.notes(other).length === 1 && t.idle(other), "the first turn's news");
    t.backend.sendMessage(worker, "background");
    // Its turn has ended; the command runs on in the background.
    await waitFor(() => t.results(worker).length === 2, "the turn that starts the background command");
    expect((await t.call("settle_thread", { threadId: worker })).text).toMatch(/Pending work/);
    await t.backend.settleThread(worker);
    await waitFor(() => t.notes(other).length === 2, "the other watcher's note");
    expect(t.notes(other)[1]).toContain(`(${worker}) stopped. Settled.`);
    await waitFor(() => t.notes(t.self).length === 2, "parent notified of direct settlement");
    expect(t.queued(t.self)).toEqual([]);
    t.backend.shutdown();
  });

  it.each(["before", "after"])("delivers reports only while the watcher is active (%s settlement)", async timing => {
    const t = await setUp();
    const status = { head: "a", checks: "passing" as const, failed: [], running: 0, review: null, unresolved: 0, conflicts: false };
    t.github.put("acme/app", { kind: "github-pr", number: 4, title: "Mine", state: "open", status });
    await t.backend.addLink(t.self, "acme/app#4", "implementing");
    await t.backend.refreshLinks(t.self);
    const worker = await t.start("hello");
    await t.call("watch_thread", { threadId: worker, events: ALL });
    const release = holdNextTurn(t.runners[0]);
    t.backend.sendMessage(t.self, "work");
    await waitFor(() => t.statusOf(t.self) === "running", "watcher running");
    t.github.setState("acme/app", 4, "merged");
    await t.backend.refreshLinks(t.self);
    const settled = () => t.thread(t.self)?.settledAt != null;
    if (timing === "after") {
      release();
      await waitFor(() => t.idle(t.self), "watcher idle");
      await t.backend.refreshLinks(t.self);
      expect(settled()).toBe(false); // The active watch still needs its reports.
      await t.backend.settleThread(t.self);
      expect(settled()).toBe(true);
    }
    t.backend.sendMessage(worker, "more");
    await waitFor(() => t.results(worker).length === 2 && t.idle(worker), "the worker's turn");
    if (timing === "before") {
      await waitFor(() => t.queued(t.self).length === 1, "pending report");
      expect(settled()).toBe(false);
      release();
      await waitFor(() => t.notes(t.self).length === 1 && t.idle(t.self), "report delivered");
    }
    expect(t.notes(t.self)).toHaveLength(timing === "before" ? 1 : 0);
    expect(t.queued(t.self)).toEqual([]);
    t.backend.shutdown();
  });

  it.each(["before", "during", "replace"])("keeps queued snooze provenance on editor save (%s)", async action => {
    const t = await setUp(5);
    const worker = await t.start();
    t.backend.watchThread(t.self, worker, ALL);
    const release = holdNextTurn(t.runners[0]);
    t.backend.sendMessage(t.self, "work");
    t.backend.sendMessage(worker, "held message");
    await waitFor(() => t.queued(t.self).length === 1, "report");
    const item = t.backend.getQueue(t.self).items[0];
    t.backend.updateQueuedMessage(item.id, { editor: "a", editing: true });
    if (action !== "before") t.backend.snoozeThread(worker, 60);
    t.backend.updateQueuedMessage(item.id, { editor: "a", editing: false, text: action === "replace" ? "replacement" : item.text });
    if (action === "before") t.backend.snoozeThread(worker, 60);
    release();
    await waitFor(() => t.idle(t.self), "first turn");
    expect(t.notes(t.self)).toEqual([]);
    t.backend.unsnoozeThread(worker);
    if (action === "replace") {
      await sleep(80);
      expect(t.userTexts(t.self)).toContain("replacement");
      expect(t.notes(t.self)).toEqual([]);
    } else await waitFor(() => t.notes(t.self).length === 1 && t.idle(t.self), "one update");
    t.backend.shutdown();
  });

  it("adds no news to a queued note the user is editing", async () => {
    const t = await setUp();
    const [a, b] = [await t.start("one"), await t.start("two")];
    await t.call("watch_thread", { threadId: a, events: ALL });
    await t.call("watch_thread", { threadId: b, events: ALL });
    // Held, since a busy machine can outlast a "slow" turn before the notes arrive.
    holdNextTurn(t.runners[0]);
    t.backend.sendMessage(t.self, "work");
    await waitFor(() => t.statusOf(t.self) === "running", "the watcher's turn");
    t.backend.sendMessage(a, "more");
    await waitFor(() => t.queued(t.self).length === 1, "a's note");
    const note = t.backend.getQueue(t.self).items[0];
    t.backend.updateQueuedMessage(note.id, { editing: true, editor: "window" });
    t.backend.sendMessage(b, "more");
    await waitFor(() => t.queued(t.self).length === 2, "b's own note");
    expect(t.queued(t.self)[0]).toBe(note.text);
    expect(t.queued(t.self)[1]).toContain(`(${b})`);
    t.backend.shutdown();
  });

  it("adds no news to a queued note that's being sent", async () => {
    const t = await setUp();
    const [a, b] = [await t.start("one"), await t.start("two")];
    for (const id of [a, b]) t.backend.watchThread(t.self, id, ALL);
    // Only stopping it ends this turn, and that takes until it's released.
    t.runners[0]["timeScale"] = 1000;
    t.backend.sendMessage(t.self, "slow waiting");
    t.backend.sendMessage(a, "more");
    await waitFor(() => t.queued(t.self).length === 1, "a's note");
    const note = t.backend.getQueue(t.self).items[0];
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const interrupt = t.runners[0].interrupt.bind(t.runners[0]);
    vi.spyOn(t.runners[0], "interrupt").mockImplementationOnce(async (...args) => { await held; return interrupt(...args); });
    const sending = t.backend.sendQueuedMessage(note.id, "now");
    t.backend.sendMessage(b, "more");
    await waitFor(() => t.queued(t.self).length === 2, "b's own note");
    expect(t.queued(t.self)[0]).toBe(note.text);
    expect(t.queued(t.self)[1]).toContain(`(${b})`);
    release();
    await sending;
    t.backend.shutdown();
  });

  it("refuses watches that would send news round in a circle", async () => {
    const t = await setUp();
    const [a, b] = [await t.start("a"), await t.start("b")];
    expect(await t.call("watch_thread", { threadId: t.self, events: ALL })).toMatchObject({ error: true, text: expect.stringMatching(/itself/) });
    expect((await t.call("watch_thread", { threadId: a, events: ALL })).text).toMatch(/^Watching it for/);
    // Watching it again only changes what for.
    expect((await t.call("watch_thread", { threadId: a, events: ["pr"] })).text).toBe("Watching it for: pr.");
    // a → b, then self → a → b: b watching self or a closes a circle.
    expect((await t.call("watch_thread", { threadId: b, events: ALL }, a)).text).toMatch(/^Watching it for/);
    expect(await t.call("watch_thread", { threadId: t.self, events: ALL }, b)).toMatchObject({ error: true, text: expect.stringMatching(/circle/) });
    expect(await t.call("watch_thread", { threadId: a, events: ALL }, b)).toMatchObject({ error: true, text: expect.stringMatching(/circle/) });
    // Two watching the same thread is no circle.
    expect((await t.call("watch_thread", { threadId: b, events: ALL })).text).toMatch(/^Watching it for/);
    expect((await t.call("unwatch_thread", { threadId: b })).text).toBe("No longer watching it.");
    expect((await t.call("unwatch_thread", { threadId: b })).text).toBe("You weren't watching it.");
  });

  it("sends nothing to a watcher that unwatched or was settled, and forgets watches with either thread", async () => {
    const t = await setUp();
    const [a, b] = [await t.start("a"), await t.start("b")];
    await t.call("watch_thread", { threadId: a, events: ALL });
    await t.call("watch_thread", { threadId: b, events: ALL });
    await t.call("unwatch_thread", { threadId: a });
    t.backend.sendMessage(a, "more");
    await waitFor(() => t.results(a).length === 2 && t.idle(a), "a's turn");

    await t.backend.settleThread(t.self);
    t.backend.sendMessage(b, "more");
    await waitFor(() => t.results(b).length === 2 && t.idle(b), "b's turn");
    await sleep(50);
    expect(t.notes(t.self)).toEqual([]);
    // Not taken back from settled by the news.
    expect(t.thread(t.self)?.settledAt).not.toBeNull();

    await t.backend.deleteThread(b, false);
    expect(t.backend.watchesOf(t.self)).toEqual({ watching: [], watchedBy: [] });
    t.backend.unsettleThread(t.self);
    await t.call("watch_thread", { threadId: a, events: ALL });
    await t.backend.deleteThread(t.self, false);
    expect(t.backend.watchesOf(a)).toEqual({ watching: [], watchedBy: [] });
  });

  it("says when a watched thread's PR is merged, closed or starts to conflict", async () => {
    const t = await setUp();
    const status = { head: "a", checks: "passing" as const, failed: [], running: 0, review: null, unresolved: 0, conflicts: false };
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open", status });
    t.github.put("acme/app", { kind: "github-pr", number: 2, title: "Two", state: "open", status });
    t.github.put("acme/app", { kind: "github-pr", number: 3, title: "Three", state: "open", status });
    const worker = await t.start("hello");
    for (const n of [1, 2, 3]) await t.backend.addLink(worker, `acme/app#${n}`, "implementing");
    await t.backend.refreshLinks(worker);
    await t.call("watch_thread", { threadId: worker, events: ["pr"] });

    t.github.setStatus("acme/app", 1, { conflicts: true });
    t.github.setState("acme/app", 2, "merged");
    t.github.setState("acme/app", 3, "closed");
    t.github.setStatus("acme/app", 3, { conflicts: true });
    await t.backend.refreshLinks(worker);
    await waitFor(() => t.notes(t.self).length === 1, "the PR note");
    const [note] = t.notes(t.self);
    expect(note).toContain(`(${worker}): its PR "One" [acme/app#1](https://github.com/acme/app/pull/1) now conflicts with its base branch.`);
    expect(note).toContain(`(${worker}): its PR "Two" [acme/app#2](https://github.com/acme/app/pull/2) was merged.`);
    expect(note).toContain(`(${worker}): its PR "Three" [acme/app#3](https://github.com/acme/app/pull/3) was closed.`);
    expect(note.match(/now conflicts/g)).toHaveLength(1);
    // Already conflicting: no news when something else changes.
    await waitFor(() => t.idle(t.self), "the note's turn");
    t.github.setStatus("acme/app", 1, { checks: "failing" });
    await t.backend.refreshLinks(worker);
    await sleep(50);
    expect(t.notes(t.self)).toHaveLength(1);
    t.backend.shutdown();
  });

  it("says nothing of PRs a watched thread only reviews, or that were merged while it was settled", async () => {
    const t = await setUp();
    const status = { head: "a", checks: "passing" as const, failed: [], running: 0, review: null, unresolved: 0, conflicts: false };
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "Theirs", state: "open", status });
    t.github.put("acme/app", { kind: "github-pr", number: 2, title: "Mine", state: "open", status });
    const worker = await t.start("hello");
    await t.backend.addLink(worker, "acme/app#1", "reviewing");
    await t.backend.addLink(worker, "acme/app#2", "implementing");
    await t.backend.refreshLinks(worker);
    await t.call("watch_thread", { threadId: worker, events: ALL });
    t.github.setState("acme/app", 1, "merged");
    await t.backend.refreshLinks(worker);
    await t.backend.settleThread(worker);
    t.github.setState("acme/app", 2, "merged");
    t.backend.unsettleThread(worker);
    await t.backend.refreshLinks(worker);
    await waitFor(() => t.thread(worker)?.links.find((l) => l.ref === "acme/app#2")?.state === "merged", "the merge to be seen");
    await sleep(50);
    expect(t.notes(t.self)).toEqual([]);
    t.backend.shutdown();
  });

  it("uses stored PR metadata for turn news and never borrows another PR's title", () => {
    const link = { kind: "github-pr" as const, role: "implementing" as const, ref: "acme/app#7", title: null, url: "https://github.com/acme/app/pull/7" };
    const thread = { id: "t", title: "Authentication", links: [link] };
    const named = { ...thread, links: [{ ...link, title: "Fix\nlogin" }] };
    expect(watchLine(named, { kind: "finished", lastReply: null })).toContain('Linked PRs: "Fix login" [acme/app#7](https://github.com/acme/app/pull/7).');
    expect(watchLine(thread, { kind: "pr", ref: link.ref, change: "closed" })).toContain("its PR [acme/app#7](https://github.com/acme/app/pull/7) was closed.");
    expect(watchLine(named, { kind: "pr", ref: "acme/app#8", change: "merged" })).toContain("its PR acme/app#8 was merged.");
  });

  it("bounds linked PRs in routine updates and skips issues and blank titles", () => {
    const links = [1, 2, 3, 4].map((n) => ({ kind: "github-pr" as const, role: "implementing" as const, ref: `org/repo#${n}`, title: " ", url: null }));
    const thread = { id: "t", title: "Fix login", links: [...links, { ...links[0], kind: "github-issue" as const }] };
    expect(watchLine(thread, { kind: "stopped" }, "My\napp")).toBe(
      'Thread "Fix login" in "My app" (t) stopped. Linked PRs: org/repo#2, org/repo#3, org/repo#4, plus 1 more.',
    );
  });

  it("lists only the PRs a thread implements in routine updates, but still names a reviewed PR's own news", () => {
    const own = { kind: "github-pr" as const, role: "implementing" as const, ref: "org/repo#1", title: "Mine", url: null };
    const reviewed = { kind: "github-pr" as const, role: "reviewing" as const, ref: "org/repo#2", title: "Theirs", url: null };
    expect(watchLine({ id: "t", title: "Fix", links: [own, reviewed] }, { kind: "stopped" })).toBe('Thread "Fix" (t) stopped. Linked PRs: "Mine" org/repo#1.');
    expect(watchLine({ id: "t", title: "Fix", links: [reviewed] }, { kind: "stopped" })).toBe('Thread "Fix" (t) stopped.');
    expect(watchLine({ id: "t", title: "Fix", links: [reviewed] }, { kind: "pr", ref: "org/repo#2", change: "merged" })).toContain('its PR "Theirs" org/repo#2 was merged.');
  });

  it("writes notes that can be grown, on one line per item", () => {
    const line = watchLine({ id: "t1", title: "Fix\nlogin" }, { kind: "finished", lastReply: "Done.\n\nAll tests pass." });
    expect(line).toBe('Thread "Fix login" (t1) finished: "Done. All tests pass."');
    const note = watchNote([line]);
    expect(parseThreadNews(note)).toHaveLength(1);
    const grown = addToWatchNote(note, [watchLine({ id: "t2", title: "B" }, { kind: "stopped" })])!;
    expect(parseThreadNews(grown)).toHaveLength(2);
    expect(grown).toContain(`- ${line}\n- Thread "B" (t2) stopped`);
    expect(parseThreadNews(`${note} and more`)).toBeNull();
    expect(watchLine({ id: "t", title: "T" }, { kind: "approval", approvalId: "a1", toolName: "Bash", input: { command: "git push" } })).toBe('Thread "T" (t) is waiting for approval a1 to use Bash: "git push"');
    expect(watchLine({ id: "t", title: "T" }, { kind: "approval", approvalId: "a2", toolName: "mcp__nimis__list_threads", input: {} })).toBe('Thread "T" (t) is waiting for approval a2 to use Nimis · list_threads.');
  });
});

describe("answering a watched thread's approvals and questions", () => {
  /** The approval or question `id` waits on now. */
  const waiting = (t: Awaited<ReturnType<typeof setUp>>, id: string) => t.backend.pendingApprovals().find((a) => a.threadId === id);
  /** The auto-answered events stored for a thread. */
  const answers = (t: Awaited<ReturnType<typeof setUp>>, id: string) => t.backend.getEvents(id).flatMap((e) => (e.event.kind === "auto-answered" ? [e.event] : []));

  it("lets a watcher allow or deny a tool call, recording which thread answered", async () => {
    const t = await setUp();
    const other = await t.start("hello");
    // The fake watcher would answer from the news itself, so its turn on it is held.
    holdNextTurn(t.runners[1]);
    const worker = await t.start("hello", "auto");
    await t.call("watch_thread", { threadId: worker, events: ["needs-input"] }, other);
    // Another thread waiting too, which isn't the worker's.
    const bystander = await t.start("hello", "auto");
    t.backend.sendMessage(bystander, "run a tool");
    t.backend.sendMessage(worker, "run a tool");
    await waitFor(() => !!waiting(t, worker) && !!waiting(t, bystander), "the approvals");
    const details = JSON.parse((await t.call("get_thread", { threadId: worker }, other)).text);
    expect(details.waitingFor).toEqual([expect.objectContaining({ approvalId: waiting(t, worker)!.id, tool: "Bash", call: expect.any(String), canAllow: true })]);
    expect(details.waitingFor[0]).not.toHaveProperty("whyNot");
    expect((await t.call("answer_approval", { threadId: worker, approvalId: waiting(t, worker)!.id, allow: true }, other)).text).toBe("Allowed its Bash call.");
    await waitFor(() => t.results(worker).length === 2 && t.idle(worker), "the turn to finish");
    expect(answers(t, worker)).toEqual([expect.objectContaining({ allowed: true, byThread: other })]);
    expect(t.backend.getEvents(worker).some((e) => e.event.kind === "denied")).toBe(false);

    t.backend.sendMessage(worker, "run a tool");
    await waitFor(() => !!waiting(t, worker), "the second approval");
    const toolUseId = waiting(t, worker)!.toolUseId;
    expect((await t.call("answer_approval", { threadId: worker, approvalId: waiting(t, worker)!.id, allow: false, message: "use the test script" }, other)).text).toBe("Denied its Bash call.");
    await waitFor(() => t.results(worker).length === 3 && t.idle(worker), "the turn to finish");
    expect(answers(t, worker)[1]).toMatchObject({ toolUseId, allowed: false, byThread: other });
    // Denied by the thread, not the user.
    expect(t.backend.getEvents(worker).some((e) => e.event.kind === "denied")).toBe(false);
    const denial = t.backend.getEvents(worker).flatMap((e) => (e.event.kind === "tool-results" ? e.event.results : [])).find((r) => r.toolId === toolUseId);
    expect(denial?.text).toContain(`Denied by the thread watching this one (${other}): use the test script`);
    t.backend.shutdown();
  });

  it("updates the assistant's shown watches when an answer adds needs-input to one", async () => {
    const t = await setUp();
    const assistant = (await t.backend.createAssistant({ permissionMode: "bypassPermissions" })).id;
    const worker = await t.start("hello", "auto");
    await t.call("watch_thread", { threadId: worker, events: ["finished"] }, assistant);
    t.backend.sendMessage(worker, "run a tool");
    await waitFor(() => !!waiting(t, worker), "the approval");
    t.events.length = 0;
    const result = await t.call("answer_approval", { threadId: worker, approvalId: waiting(t, worker)!.id, allow: false, userRequested: true }, assistant);
    expect(result.error, result.text).toBe(false);
    expect(t.backend.watchesOf(assistant).watching[0].events).toEqual(["finished", "needs-input"]);
    expect(t.events).toContainEqual(expect.objectContaining({ type: "thread-updated", thread: expect.objectContaining({ id: assistant }) }));
    t.backend.shutdown();
  });

  it("lets a watcher answer or dismiss questions", async () => {
    const t = await setUp();
    const other = await t.start("hello");
    const worker = await t.start("hello");
    await t.call("watch_thread", { threadId: worker, events: ["needs-input"] }, other);
    t.backend.sendMessage(worker, "ask a question");
    await waitFor(() => !!waiting(t, worker), "the questions");
    const { approvalId } = JSON.parse((await t.call("get_thread", { threadId: worker }, other)).text).waitingFor[0];
    expect(JSON.parse((await t.call("get_thread", { threadId: worker }, other)).text).waitingFor[0]).toMatchObject({ canAllow: true, questions: [{ question: "Which date library should I use?", options: expect.arrayContaining(["Day.js"]) }, expect.anything()] });
    // Allowing isn't answering, and every question needs an answer.
    expect(await t.call("answer_approval", { threadId: worker, approvalId, allow: true }, other)).toMatchObject({ error: true, text: expect.stringMatching(/answer_question/) });
    expect(await t.call("answer_question", { threadId: worker, approvalId, answers: { "Which date library should I use?": "Day.js" } }, other)).toMatchObject({ error: true, text: expect.stringMatching(/Answer "Which checks/) });
    const all = { "Which date library should I use?": "Day.js", "Which checks should run before each commit?": "Tests" };
    expect((await t.call("answer_question", { threadId: worker, approvalId, answers: all }, other)).text).toBe("Answered.");
    await waitFor(() => t.results(worker).length === 2 && t.idle(worker), "the turn to finish");
    expect(answers(t, worker)).toEqual([expect.objectContaining({ allowed: true, byThread: other })]);
    expect(t.backend.getEvents(worker).some((e) => e.event.kind === "reply" && JSON.stringify(e.event).includes("Day.js"))).toBe(true);

    t.backend.sendMessage(worker, "ask a question");
    await waitFor(() => !!waiting(t, worker), "the next questions");
    expect((await t.call("answer_approval", { threadId: worker, approvalId: waiting(t, worker)!.id, allow: false }, other)).text).toBe("Dismissed its questions.");
    await waitFor(() => t.results(worker).length === 3 && t.idle(worker), "the turn to finish");
    expect(answers(t, worker)[1]).toMatchObject({ allowed: false, byThread: other });
    const results = t.backend.getEvents(worker).flatMap((e) => (e.event.kind === "tool-results" ? e.event.results : []));
    expect(results.at(-1)?.text).toContain("The thread watching yours dismissed your questions");
    t.backend.shutdown();
  });

  it("answers only for a thread watching for needs-input, never its own, and leaves wide removals outside bypass to the user", async () => {
    const t = await setUp();
    const other = await t.start("hello");
    // The fake watcher would answer from the news itself, so its turn on it is held.
    holdNextTurn(t.runners[1]);
    const worker = await t.start("hello", "auto");
    await t.call("watch_thread", { threadId: worker, events: ["finished"] }, other);
    t.backend.sendMessage(worker, "run a tool");
    await waitFor(() => !!waiting(t, worker), "the approval");
    const approvalId = waiting(t, worker)!.id;
    // get_thread says up front what answer_approval would refuse.
    const access = async (from: string) => JSON.parse((await t.call("get_thread", { threadId: worker }, from)).text).waitingFor[0];
    expect(await access(other)).toMatchObject({ canAllow: false, whyNot: expect.stringMatching(/needs-input/) });
    expect(await access(worker)).toMatchObject({ canAllow: false, whyNot: expect.stringMatching(/its own/) });
    expect(await t.call("answer_approval", { threadId: worker, approvalId, allow: true }, other)).toMatchObject({ error: true, text: expect.stringMatching(/needs-input/) });
    expect(await t.call("answer_approval", { threadId: worker, approvalId, allow: true }, worker)).toMatchObject({ error: true, text: expect.stringMatching(/its own/) });
    expect(await t.call("answer_approval", { threadId: worker, approvalId: "nope", allow: true }, other)).toMatchObject({ error: true, text: expect.stringMatching(/no approval/) });
    await t.call("watch_thread", { threadId: worker, events: ["needs-input"] }, other);
    expect(await access(other)).toMatchObject({ canAllow: true });
    expect(await t.call("answer_question", { threadId: worker, approvalId, answers: {} }, other)).toMatchObject({ error: true, text: expect.stringMatching(/isn't a question/) });
    expect((await t.call("answer_approval", { threadId: worker, approvalId, allow: true }, other)).text).toBe("Allowed its Bash call.");
    // Answered once: a second answer finds nothing waiting.
    expect(await t.call("answer_approval", { threadId: worker, approvalId, allow: false }, other)).toMatchObject({ error: true, text: expect.stringMatching(/no approval/) });
    await waitFor(() => t.idle(worker), "the turn to finish");

    // Only bypass peers may approve safety checks.
    for (const mode of ["auto", "bypassPermissions"] as const) {
      await t.backend.setPermissionMode(worker, mode);
      t.backend.sendMessage(worker, "safety");
      await waitFor(() => !!waiting(t, worker), `the hook write's check in ${mode}`);
      const check = waiting(t, worker)!.id;
      if (mode === "bypassPermissions") {
        expect(await access(other)).toMatchObject({ canAllow: true });
        expect((await t.call("answer_approval", { threadId: worker, approvalId: check, allow: true }, other)).error).toBe(false);
        await waitFor(() => !!waiting(t, worker), "wide removal");
        expect((await t.call("answer_approval", { threadId: worker, approvalId: waiting(t, worker)!.id, allow: true }, other)).error).toBe(false);
        await waitFor(() => t.idle(worker), "safety turn");
        continue;
      }
      expect(await access(other)).toMatchObject({ canAllow: false, whyNot: expect.stringMatching(/Only the user can allow this: it's one of Claude Code's safety checks/) });
      expect(await t.call("answer_approval", { threadId: worker, approvalId: check, allow: true }, other)).toMatchObject({ error: true, text: expect.stringMatching(/Only the user can allow this: it's one of Claude Code's safety checks/) });
      expect(waiting(t, worker)?.id).toBe(check);
      expect((await t.call("answer_approval", { threadId: worker, approvalId: check, allow: false }, other)).text).toBe("Denied its Bash call.");
      {
        await waitFor(() => waiting(t, worker)?.input.command === "rm -rf ~/", "the wide removal's check");
        const removal = waiting(t, worker)!.id;
        expect(await t.call("answer_approval", { threadId: worker, approvalId: removal, allow: true }, other)).toMatchObject({ error: true, text: expect.stringMatching(/it removes/) });
        expect((await t.call("answer_approval", { threadId: worker, approvalId: removal, allow: false }, other)).text).toBe("Denied its Bash call.");
      }
      await waitFor(() => t.idle(worker) || !!waiting(t, worker), "the turn to finish");
      while (waiting(t, worker)) await t.call("answer_approval", { threadId: worker, approvalId: waiting(t, worker)!.id, allow: false }, other);
      await waitFor(() => t.idle(worker), "the turn to finish");
    }
    t.backend.shutdown();
  });

  it("leaves to the user what a runner marked as theirs and a safety check, allows their own rules only on request, and checks whose approval it is", async () => {
    const t = await setUp();
    const other = await t.start("hello");
    const worker = await t.start("hello", "auto");
    await t.call("watch_thread", { threadId: worker, events: ["needs-input"] }, other);
    const backend = t.backend as unknown as {
      requestApproval(id: string, tool: string, input: Record<string, unknown>, toolUseId: string, reason: string | undefined, signal: AbortSignal, agentId?: string, safetyCheck?: string | null, userOnly?: boolean | "rule"): Promise<unknown>;
    };
    const signal = new AbortController().signal;
    const results = [
      backend.requestApproval(worker, "Bash", { command: "git push" }, "toolu_rule", undefined, signal, undefined, null, "rule"),
      backend.requestApproval(worker, "mcp__nimis__relaunch_nimis", { relaunchInto: "main" }, "toolu_relaunch", undefined, signal),
      // A schedule change stays the user's even when one of their own rules asked about it.
      backend.requestApproval(worker, "mcp__nimis__delete_schedule", { id: "s" }, "toolu_schedule", undefined, signal, undefined, null, "rule"),
      backend.requestApproval(worker, "Write", { file_path: "~/.claude/settings.json" }, "toolu_check", undefined, signal, undefined, "check"),
      backend.requestApproval(worker, "Bash", { command: "cat ~/.ssh/config" }, "toolu_sandbox", undefined, signal, undefined, null, true),
      backend.requestApproval(worker, "Bash", { command: "rm -rf ~" }, "toolu_wide", undefined, signal, undefined, "wide-removal"),
    ];
    // Every one is news, each with its id.
    await waitFor(() => t.notes(other).join("").split("is waiting for approval").length === 7, "news of all six");
    const ids = t.backend.pendingApprovals().map((a) => a.id);
    for (const id of ids) expect(t.notes(other).join("")).toContain(`approval ${id} to use`);
    const listed = JSON.parse((await t.call("get_thread", { threadId: worker }, other)).text).waitingFor;
    const whys = [/own ask rules or hooks.*pass userRequested/, /relaunching Nimis/, /changing a schedule/, /safety checks/, /beyond the thread's sandbox/, /top-level path/];
    for (const [i, id] of ids.entries()) {
      expect(listed.find((w: { approvalId: string }) => w.approvalId === id)).toMatchObject({ canAllow: false, whyNot: expect.stringMatching(whys[i]) });
      expect(await t.call("answer_approval", { threadId: worker, approvalId: id, allow: true }, other)).toMatchObject({ error: true, text: expect.stringMatching(whys[i]) });
    }
    // Named for the wrong thread: refused, whatever it would do.
    expect(await t.call("answer_approval", { threadId: other, approvalId: ids[0], allow: false }, other)).toMatchObject({ error: true, text: expect.stringMatching(/no approval/) });
    // On the user's request, a watcher allows what their own rules reserve for them, never the rest.
    for (const id of ids.slice(1)) {
      expect(await t.call("answer_approval", { threadId: worker, approvalId: id, allow: true, userRequested: true }, other)).toMatchObject({ error: true, text: expect.not.stringMatching(/userRequested/) });
    }
    expect((await t.call("answer_approval", { threadId: worker, approvalId: ids[0], allow: true, userRequested: true }, other)).error).toBe(false);
    expect(await results[0]).toMatchObject({ allow: true });
    for (const id of ids.slice(1)) expect((await t.call("answer_approval", { threadId: worker, approvalId: id, allow: false }, other)).error).toBe(false);
    expect(t.backend.pendingApprovals()).toEqual([]);
    expect(await Promise.all(results.slice(1))).toMatchObject(Array(5).fill({ allow: false }));
    t.backend.shutdown();
  });

  it("has the fake coordinator approve its child's call, from the news", async () => {
    const t = await setUp();
    const child = await t.child("run a tool", "auto", ["needs-input"]);
    await waitFor(() => answers(t, child).length === 1 && t.idle(child), "the coordinator's answer");
    expect(answers(t, child)[0]).toMatchObject({ allowed: true, byThread: t.self });
    t.backend.shutdown();
  });
});
