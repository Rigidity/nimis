import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { rollbackPoints } from "@shared/rollback";
import type { ProviderId } from "@shared/providers";
import { withSenderNote } from "@shared/threadRefs";
import type { EventsAnswer, Thread } from "@shared/types";
import { FakeRunner, type FakeRunnerOptions, forkFakeSession } from "../sandbox/fakeRunner";
import { timelinePage } from "../test/timelinePage";
import { commit, makeBackend, makeProject, sh, waitFor } from "../test/helpers";
import type { BackendOptions } from "./backend";
import { plainInput } from "./claude/runner";
import { realPath } from "./git";
import { githubLink } from "./links";
import { nimisMcp } from "./mcp";
import { KEEP_MS, LIMITS, MAX_FILE_BYTES } from "./turnSnapshots";
import type { AgentInput, RunnerHooks } from "./runner";

const MODELS: Record<ProviderId, string> = { claude: "claude-sonnet-5-6", codex: "gpt-6-luna" };

/** A project whose sessions make scripted edits, and record what they're sent. `dir` opens the backend another test left. */
async function setup({ dir, fake: fakeOptions, backend: over }: { dir?: string; fake?: FakeRunnerOptions; backend?: BackendOptions } = {}) {
  /** What each next turn does before the agent gets its message, so at the turn's start. */
  const edits: (() => void | Promise<void>)[] = [];
  const sent: string[] = [];
  /** The same as Claude Code gets it: text the user didn't write is plain text. */
  const plain: string[] = [];
  const sessions: (string | null)[] = [];
  const forkSession = vi.fn<NonNullable<BackendOptions["forkSession"]>>(() => forkFakeSession());
  let recorded = async () => {};
  const runner = (thread: Thread, hooks: RunnerHooks) => {
    sessions.push(thread.sessionId);
    const fake = new FakeRunner(thread, hooks, { timeScale: 0.02, ...fakeOptions });
    const send = fake.send.bind(fake);
    fake.send = (input: AgentInput, ...rest) => {
      sent.push(typeof input === "string" ? input : input.text);
      if (typeof input !== "string") plain.push(plainInput(input).text);
      const edit = edits.shift();
      if (!edit) return send(input, ...rest);
      void recorded().then(edit).then(() => send(input, ...rest));
    };
    return fake;
  };
  const backendOptions = { findAgent: () => "/fake/agent", forkSession, ...over };
  const t = dir ? { ...(await makeBackend(dir, { runner, backend: backendOptions })), dir } : await makeProject({ runner, backend: backendOptions });
  onTestFinished(() => t.backend.shutdown());
  recorded = () => t.backend.turnsRecorded();
  const { backend, store } = t;
  await backend.updateSettings({ providers: ["claude", "codex"] });
  const [project] = backend.listProjects();
  const idle = async (id: string, turns: number) => {
    await waitFor(() => t.results(id).length >= turns && ["idle", "error"].includes(t.statusOf(id)!), `turn ${turns}`, 20_000);
    await recorded();
  };
  const cwd = (id: string) => t.thread(id)!.cwd;
  /** Agrees to what the preview shows, as the user does. */
  const rollBack = async (id: string, seq: number) => {
    const preview = await backend.rollbacks.preview(id, seq);
    await backend.rollbacks.run(id, seq, preview.blocked === null ? preview.state : "");
  };
  const rolledBack = (id: string) => backend.getEvents(id).flatMap((e) => (e.event.kind === "rolled-back" ? [{ seq: e.seq, ...e.event }] : []));
  return {
    ...t, edits, sent, plain, sessions, forkSession, idle, cwd, rolledBack,
    /** Starts a thread whose first turn makes `edit`. */
    async start(edit: (cwd: string) => void = () => {}, { workspace = "local", provider = "claude", prompt = "first", projectId = project.id }: { workspace?: "local" | "worktree"; provider?: ProviderId; prompt?: string; projectId?: string } = {}) {
      let id = "";
      edits.push(() => edit(cwd(id)));
      ({ id } = await backend.createThread({ projectId, prompt, workspace, provider, model: MODELS[provider], permissionMode: "bypassPermissions", fromUser: true }));
      await idle(id, 1);
      // The fake reports its own name as the model.
      store.updateThread(id, { model: MODELS[provider] });
      return id;
    },
    async turn(id: string, edit: (cwd: string) => void = () => {}, text = "next") {
      const { length } = t.results(id);
      edits.push(() => edit(cwd(id)));
      backend.sendMessage(id, text);
      await idle(id, length + 1);
    },
    /** The replies the thread can go back to, oldest first. */
    points: (id: string) => rollbackPoints(backend.getEvents(id), t.thread(id)!.provider),
    preview: (id: string, seq: number) => backend.rollbacks.preview(id, seq),
    rollBack,
    undo: (id: string) => rollBack(id, rolledBack(id).at(-1)!.seq),
    refs: (id: string) => sh(cwd(id), "for-each-ref", "--format=%(refname)", `refs/nimis/checkpoints/${id}`).split("\n").filter(Boolean),
    /** All that a refused rollback must leave alone. */
    state: (id: string) => ({
      thread: { ...t.thread(id)!, updatedAt: 0 }, events: backend.getEvents(id).length, queue: t.queued(id),
      git: [sh(cwd(id), "status", "--porcelain=v2", "--branch", "--untracked-files=all"), sh(cwd(id), "ls-files", "--stage"), sh(cwd(id), "for-each-ref")],
      files: Object.fromEntries(sh(cwd(id), "ls-files", "-z", "--cached", "--others").split("\0").filter(Boolean).map((file) => [file, read(cwd(id), file)])),
    }),
  };
}

type Test = Awaited<ReturnType<typeof setup>>;
const write = (file: string, text: string) => (cwd: string) => writeFileSync(join(cwd, file), text);
const read = (cwd: string, file: string) => (existsSync(join(cwd, file)) ? readFileSync(join(cwd, file), "utf8") : null);

/** Expects both the preview and the rollback to refuse, with nothing changed. */
async function refused(t: Test, id: string, seq: number, reason: RegExp) {
  const before = t.state(id);
  expect((await t.preview(id, seq)).blocked).toMatch(reason);
  await expect(t.rollBack(id, seq)).rejects.toThrow(reason);
  expect(t.state(id)).toEqual(before);
}

/** Runs `then` right after the nth time a rollback finds the folder free. */
function afterCheck(t: Test, nth: number, then: () => void) {
  const rollbacks = t.backend.rollbacks as unknown as { checkFree(...args: unknown[]): void };
  const check = rollbacks.checkFree.bind(rollbacks);
  let calls = 0;
  vi.spyOn(rollbacks, "checkFree").mockImplementation((...args) => {
    check(...args);
    if (++calls === nth) then();
  });
}

describe("rolling a thread back", { timeout: 90_000 }, () => {
  it.each([["claude", "worktree"], ["codex", "local"]] as const)("puts its files and conversation back together (%s, %s)", async (provider, workspace) => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"), { provider, workspace });
    const cwd = t.cwd(id);
    await t.turn(id, (dir) => {
      write("a.txt", "two\n")(dir);
      commit(dir, "b.txt", "b\n", "Add b");
    }, "second");
    writeFileSync(join(cwd, "a.txt"), "two, edited by the user\n");
    const [point] = t.points(id);
    const before = t.thread(id)!;
    const head = sh(cwd, "rev-parse", "HEAD");

    expect(await t.preview(id, point.seq)).toMatchObject({
      blocked: null, between: ["a.txt"], left: [], commits: ["Add b"], staged: false, returnsTo: null,
      files: [{ path: "a.txt", status: "modified" }, { path: "b.txt", status: "deleted" }],
    });
    expect(t.forkSession).not.toHaveBeenCalled();
    await t.rollBack(id, point.seq);

    expect([read(cwd, "a.txt"), read(cwd, "b.txt")]).toEqual(["one\n", null]);
    expect(sh(cwd, "rev-parse", "HEAD")).toBe(head);
    expect(t.forkSession).toHaveBeenCalledExactlyOnceWith(provider, cwd, expect.objectContaining({ sessionId: before.sessionId, uuid: point.uuid }));
    const after = t.thread(id)!;
    expect(after).toMatchObject({ provider, model: before.model, status: "idle", costUsd: 0, title: before.title, branch: before.branch });
    expect(after.sessionId).toBe(await t.forkSession.mock.results[0].value);
    expect(t.rolledBack(id)).toEqual([{ seq: expect.any(Number), kind: "rolled-back", to: point.resultSeq, prompt: "first" }]);
    // What it changed can be read, as a turn's can.
    expect(t.backend.turnChanges(id)[0]).toMatchObject({ seq: t.rolledBack(id)[0].seq, since: "rollback", files: 2, problem: null });
    expect(t.refs(id)).toHaveLength(3);

    // The session goes on from there, told once of what it doesn't know.
    await t.turn(id, write("c.txt", "c\n"), "third");
    expect(t.sessions.at(-1)).toBe(after.sessionId);
    expect(t.sent.at(-1)).toMatch(/rolled this thread back to here[\s\S]*Add b[\s\S]*third$/);
    expect(t.backend.turnChanges(id)[0]).toMatchObject({ files: 1, since: null, prompt: "third" });
    await t.turn(id, undefined, "fourth");
    expect(t.sent.at(-1)).toBe("fourth");
  });

  it("takes back what the agent read of the user's answers on the dashboard, and gives it back when undone", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    const body = { kind: "question" as const, question: "Which?", context: "", options: ["A", "B"].map((label) => ({ label, consequence: "" })), recommended: "A", why: null, held: "x", carryingOn: null, decided: null };
    const decided = { ...body, held: null, decided: { costNow: "x", costLater: null, until: "never" as const, reached: null, step: null, reliedOnBy: [], instructed: false } };
    const add = (what: typeof body | typeof decided) => t.store.dashboard.add({ body: what, ...t.backend.dashboard.about(t.thread(id)!) }, Date.now()).id;
    const [asked, kept] = [add(body), add(decided)];
    const delivery = () => [asked, kept].map((item) => t.store.dashboard.get(item)!.answer!.delivery);
    t.backend.dashboard.keep({ items: [{ id: kept, revision: 1 }] });
    t.edits.push(() => write("a.txt", "two\n")(t.cwd(id)));
    t.backend.dashboard.answer({ id: asked, revision: 1, choice: "A" });
    await t.idle(id, 2);
    expect(delivery()).toEqual(["sent", "sent"]);
    const [chat] = [add({ ...body, question: "Which first?" })];
    t.store.appendEvent(id, { kind: "user", text: "The second one.", fromUser: true } as never);
    await t.rollBack(id, t.points(id)[0].seq);
    // Nor can it quote what the user said in that turn.
    const quoted = await nimisMcp(t.backend, id).call("close_item", { itemId: chat, as: "answered-in-chat", note: "The second one." });
    expect(quoted).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("must copy the user's own words exactly") }] });
    // A choice that was kept is told again with its next message. The answer is for the user to send again.
    expect(delivery()).toEqual(["unsent", "quiet"]);
    expect(t.store.dashboard.get(asked)!.answer!.problem).toBe("The turn that had it was rolled back.");
    await t.undo(id);
    expect(delivery()).toEqual(["sent", "sent"]);
  });

  it("opens a question again whose answer was in the chat it takes back, until that's undone", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    const body = { kind: "question" as const, question: "Which?", context: "", options: [], recommended: null, why: null, held: "x", carryingOn: null, decided: null };
    const add = (question: string) => t.store.dashboard.add({ body: { ...body, question }, ...t.backend.dashboard.about(t.thread(id)!) }, Date.now()).id;
    const [quoted, retracted] = [add("Which?"), add("Which first?")];
    const item = (which: string) => t.store.dashboard.get(which)!;
    await new Promise((resolve) => setTimeout(resolve, 2));
    t.edits.push(async () => {
      write("a.txt", "two\n")(t.cwd(id));
      for (const itemId of [quoted, retracted]) await nimisMcp(t.backend, id).call("close_item", { itemId, as: "answered-in-chat", note: "Hide it." });
    });
    t.backend.sendUserMessage(id, "Hide it.");
    await t.idle(id, 2);
    expect(item(quoted)).toMatchObject({ closed: { reason: "chat" }, answer: { note: "Hide it.", delivery: "sent" } });
    t.store.dashboard.reopen(retracted, Date.now());
    await t.rollBack(id, t.points(id)[0].seq);
    expect(item(quoted)).toMatchObject({ state: "open", closed: null, answer: null });
    await t.undo(id);
    expect(item(quoted)).toMatchObject({ closed: { reason: "chat", note: "Hide it." }, answer: { note: "Hide it." } });
    // The user said that one wasn't an answer.
    expect(item(retracted)).toMatchObject({ state: "open", answer: null });
    const close = async (itemId: string) => JSON.parse((await nimisMcp(t.backend, id).call("close_item", { itemId, as: "answered-in-chat", note: "Hide it." })).content[0].text!.replace(/^note.*/s, "null"));
    expect(await close(retracted)).toBeNull();
    // What they said before the turn that quoted it still stands without that turn.
    const [later, passedOn] = [add("Which last?"), add("Which now?")];
    await new Promise((resolve) => setTimeout(resolve, 2));
    t.edits.push(() => write("b.txt", "b\n")(t.cwd(id)));
    t.backend.sendUserMessage(id, "Hide it.");
    await t.idle(id, 3);
    // Another thread's quote isn't taken back with this one's turn.
    t.store.dashboard.setDelivery([t.store.dashboard.answer(passedOn, 1, { kind: "chat", choice: null, note: "Its lead's.", device: null, client: null }, Date.now()).item.answer!.id], "unsent");
    t.edits.push(async () => {
      write("c.txt", "c\n")(t.cwd(id));
      await close(later);
      t.backend.dashboard.read(item(passedOn).answer!, id);
    });
    t.backend.sendMessage(id, "go on");
    await t.idle(id, 4);
    expect([item(later).state, item(passedOn).answer!.delivery]).toEqual(["closed", "sent"]);
    await t.rollBack(id, t.points(id).at(-1)!.seq);
    expect([item(later).state, item(passedOn).state]).toEqual(["open", "closed"]);
    expect(await close(later)).toMatchObject({ itemId: later });
  });

  it("leaves an answer read that a later turn heard from ask_user, unless that one is rolled back too", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    const body = { kind: "question" as const, question: "Which?", context: "", options: ["A", "B"].map((label) => ({ label, consequence: "" })), recommended: "A", why: null, held: "x", carryingOn: null, decided: null };
    const { id: itemId } = t.store.dashboard.add({ body, ...t.backend.dashboard.about(t.thread(id)!) }, Date.now());
    const answer = () => t.store.dashboard.get(itemId)!.answer!;
    t.edits.push(() => write("a.txt", "two\n")(t.cwd(id)));
    const { id: replaces } = t.backend.dashboard.answer({ id: itemId, revision: 1, choice: "A" }).item.answer!;
    await t.idle(id, 2);
    await t.rollBack(id, t.points(id)[0].seq);
    expect(answer().delivery).toBe("unsent");
    // A new answer doesn't bring up one the agent no longer has.
    t.edits.push(() => write("b.txt", "b\n")(t.cwd(id)));
    t.backend.dashboard.answer({ id: itemId, revision: 1, choice: "B", replaces });
    await t.idle(id, 3);
    expect(t.sent.at(-1)).toMatch(/Answer: B/);
    expect(t.sent.at(-1)).not.toContain("They said before");
    await t.rollBack(id, t.points(id)[0].seq);
    expect(answer().delivery).toBe("unsent");
    const [heard, later] = ["heard", "later"].map((uuid) => () => t.store.appendEvent(id, { kind: "user", text: uuid, uuid } as never));
    heard();
    vi.spyOn(t.backend["dashboard"]["host"], "turnMessage").mockReturnValue("heard");
    t.backend.dashboard.read(answer(), id);
    later();
    t.backend.dashboard.rolledBack(id);
    expect(answer()).toMatchObject({ delivery: "sent", messageId: "heard" });
  });

  it("tells the agent again how to ask the user things, since the copy may lack the note about it", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    t.backend.dashboard.setMode(id, "decide");
    t.edits.push(() => write("a.txt", "two\n")(t.cwd(id)));
    t.backend.sendUserMessage(id, "more");
    await t.idle(id, 2);
    expect(t.store.questionNote(id)).toBe("decide");
    await t.rollBack(id, t.points(id)[0].seq);
    expect(t.store.questionNote(id)).toBe("unknown");
    t.store.setQuestionNote(id, "ask");
    await t.undo(id);
    expect(t.store.questionNote(id)).toBe("unknown");
  });

  it("reaches a page that was disconnected, there and back", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    const page = timelinePage(id, t);
    await page.open();
    const [point] = t.points(id);
    for (const change of [() => t.rollBack(id, point.seq), () => t.undo(id)]) {
      page.drop();
      await change();
      await page.reconnect();
      expect((page.answers.at(-1) as EventsAnswer).events.length).toBeLessThan(page.shown().length);
      expect(page.shown()).toEqual(t.backend.getEvents(id));
      expect(rollbackPoints(page.shown(), "claude")).toEqual(t.points(id));
    }
  });

  it("can be undone until the thread moves on, and again after a restart", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    const cwd = t.cwd(id);
    await t.turn(id, write("a.txt", "two\n"));
    write("staged.txt", "staged\n")(cwd);
    sh(cwd, "add", "staged.txt");
    write("staged.txt", "and edited\n")(cwd);
    const before = t.state(id);
    const [point] = t.points(id);
    expect(await t.preview(id, point.seq)).toMatchObject({ staged: true, between: ["staged.txt"] });
    await t.rollBack(id, point.seq);
    expect([read(cwd, "a.txt"), read(cwd, "staged.txt")]).toEqual(["one\n", null]);
    await t.backend.shutdown();

    const u = await setup({ dir: t.dir });
    expect(await u.preview(id, u.rolledBack(id)[0].seq)).toMatchObject({ blocked: null, files: [{ path: "a.txt" }, { path: "staged.txt" }] });
    await u.undo(id);
    const after = u.state(id);
    expect(after.thread).toEqual(before.thread);
    expect(after.git.slice(0, 2)).toEqual(before.git.slice(0, 2));
    expect([read(cwd, "a.txt"), read(cwd, "staged.txt")]).toEqual(["two\n", "and edited\n"]);
    // Its own rollback isn't one to undo, but the thread can go back again.
    await refused(u, id, u.rolledBack(id)[1].seq, /can't be undone/);
    await u.turn(id, undefined, "after the undo");
    expect(u.sent).toEqual(["after the undo"]);
    await u.rollBack(id, point.seq);
    expect(read(cwd, "a.txt")).toBe("one\n");
    await u.turn(id);
    await refused(u, id, u.rolledBack(id)[2].seq, /can't be undone/);
  });

  it("can go forward again to a turn that was undone", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    const second = t.thread(id)!.sessionId;
    await t.turn(id, write("a.txt", "three\n"));
    const [first, middle] = t.points(id);
    await t.rollBack(id, first.seq);
    expect(t.points(id).map((p) => p.seq)).toContain(middle.seq);
    await t.rollBack(id, middle.seq);
    expect(read(t.cwd(id), "a.txt")).toBe("two\n");
    expect(t.forkSession).toHaveBeenLastCalledWith("claude", expect.anything(), expect.objectContaining({ sessionId: second }));
  });

  it("changes nothing if the conversation can't go back", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    const [point] = t.points(id);
    const before = t.state(id);
    t.forkSession.mockRejectedValueOnce(new Error("Session not found."));
    await expect(t.rollBack(id, point.seq)).rejects.toThrow(/nothing was changed. Session not found/);
    expect(t.state(id)).toEqual(before);
    // Nor if a file is edited meanwhile.
    t.forkSession.mockImplementationOnce(async () => {
      write("a.txt", "typed meanwhile\n")(t.cwd(id));
      return "copy";
    });
    await expect(t.rollBack(id, point.seq)).rejects.toThrow(/changed since you opened this, so nothing was changed/);
    expect(read(t.cwd(id), "a.txt")).toBe("typed meanwhile\n");
    expect(t.state(id)).toMatchObject({ thread: before.thread, events: before.events });
    expect(t.refs(id)).toHaveLength(2);
  });

  it("changes nothing if the folder isn't as the preview showed, or a turn started since", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    const [point] = t.points(id);
    for (const change of [() => void sh(t.cwd(id), "commit", "-q", "--allow-empty", "-m", "x"), () => write("b.txt", "mine\n")(t.cwd(id)), () => void sh(t.cwd(id), "add", "b.txt"), () => void sh(t.cwd(id), "commit", "-qm", "Mine")]) {
      const seen = await t.preview(id, point.seq);
      if (seen.blocked !== null) throw new Error(seen.blocked);
      change();
      await expect(t.backend.rollbacks.run(id, point.seq, seen.state)).rejects.toThrow(/changed since you opened this/);
    }
    const now = await t.preview(id, point.seq);
    if (now.blocked !== null) throw new Error(now.blocked);
    // Sent while the files are being read: its turn isn't stopped for the rollback.
    let finish: (() => void) | undefined;
    t.edits.push(() => new Promise((resolve) => (finish = resolve)));
    afterCheck(t, 1, () => t.backend.sendMessage(id, "go on"));
    const running = t.backend.rollbacks.run(id, point.seq, now.state);
    await expect(running).rejects.toThrow(/Wait for the turn to finish/);
    await waitFor(() => !!finish, "the turn");
    finish!();
    await t.idle(id, 3);
    expect(t.eventKinds(id)).not.toContain("interrupted");
    expect([read(t.cwd(id), "a.txt"), read(t.cwd(id), "b.txt"), t.rolledBack(id).length]).toEqual(["two\n", "mine\n", 0]);
    expect(t.forkSession).not.toHaveBeenCalled();
  });

  it("names edits made since a rollback when undoing it, and won't undo what another thread did since", async () => {
    const t = await setup();
    const other = await t.start();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    sh(t.cwd(id), "add", "a.txt");
    await t.rollBack(id, t.points(id)[0].seq);
    commit(t.cwd(id), "mine.txt", "since\n");
    const [{ seq }] = t.rolledBack(id);
    expect(await t.preview(id, seq)).toMatchObject({ between: ["mine.txt"], commits: ["Change mine.txt"], files: [{ path: "a.txt" }, { path: "mine.txt", status: "deleted" }] });
    await t.turn(other, write("theirs.txt", "x\n"));
    await refused(t, id, seq, /has worked in this folder since then/);
    expect(read(t.cwd(id), "theirs.txt")).toBe("x\n");
  });

  it("won't undo what another thread did while the files were being written", async () => {
    const t = await setup();
    const other = await t.start();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    const rollBack = t.store.rollBack.bind(t.store);
    vi.spyOn(t.store, "rollBack").mockImplementationOnce((...args) => {
      write("theirs.txt", "x\n")(t.cwd(id));
      t.store.appendEvent(other, { kind: "turn-end", ok: true, durationMs: 0, turns: 1, sessionCostUsd: null });
      // Later than its own work, however quick.
      const until = Date.now() + 5;
      while (Date.now() < until);
      return rollBack(...args);
    });
    await t.rollBack(id, t.points(id)[0].seq);
    await refused(t, id, t.rolledBack(id)[0].seq, /has worked in this folder since then/);
    expect(read(t.cwd(id), "theirs.txt")).toBe("x\n");
  });

  it("names only the user's edits that are still there", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    const [first] = t.points(id);
    write("a.txt", "mine\n")(t.cwd(id));
    const between = async (seq = first.seq) => {
      const preview = await t.preview(id, seq);
      return preview.blocked ?? preview.between;
    };
    expect(await between()).toEqual(["a.txt"]);
    await t.rollBack(id, first.seq);
    await t.undo(id);
    expect(await between()).toEqual(["a.txt"]);
    await t.rollBack(id, first.seq);
    await t.turn(id, write("a.txt", "three\n"));
    expect(await between()).toEqual([]);
    // Nor when going forward to a turn that was undone.
    expect(await between(t.points(id)[1].seq)).toEqual([]);
    write("a.txt", "mine again\n")(t.cwd(id));
    expect([await between(), await between(t.points(id)[1].seq)]).toEqual([["a.txt"], ["a.txt"]]);
  });

  it("carries over what a turn that ended compacted was given", async () => {
    const t = await setup();
    const id = await t.start(undefined, { prompt: "Never touch the docs, autocompact" });
    await t.turn(id);
    await t.rollBack(id, t.points(id)[0].seq);
    await t.turn(id, undefined, "go on");
    expect(t.sent.at(-1)).toMatch(/rolled this thread back[\s\S]*Your context was compacted[\s\S]*Never touch the docs[\s\S]*go on$/);
  });

  it("knows a Codex copy's tools however many rollbacks it took", async () => {
    const t = await setup();
    const id = await t.start(undefined, { provider: "codex" });
    await t.turn(id);
    await t.turn(id);
    const [first, second] = t.points(id);
    t.store.startCodexSession(id, t.thread(id)!.sessionId, first.sessionId, "tools");
    const same = () => expect(t.store.codexTools(id)).toMatchObject({ sessionId: t.thread(id)!.sessionId, fingerprint: "tools" });
    await t.rollBack(id, second.seq);
    same();
    // To a turn of the session the copy was made from, then forward to one that was undone.
    await t.rollBack(id, first.seq);
    same();
    await t.rollBack(id, second.seq);
    same();
    // A new session with the same tools still knows of them, and one with others doesn't.
    t.store.startCodexSession(id, t.thread(id)!.sessionId, "new", "tools");
    await t.rollBack(id, first.seq);
    same();
    t.store.startCodexSession(id, t.thread(id)!.sessionId, "newer", "other tools");
    await t.rollBack(id, second.seq);
    expect(t.store.codexTools(id)).toBeNull();
  });

  it("keeps a Codex session's own tools with its copy, and gives them back on undo", async () => {
    const t = await setup();
    const id = await t.start(undefined, { provider: "codex" });
    await t.turn(id);
    const { sessionId } = t.thread(id)!;
    const tools = () => t.store["db"].prepare("SELECT codex_tools FROM threads WHERE id = ?").get(id)!.codex_tools as string;
    t.store["db"].prepare("UPDATE threads SET codex_tools = ? WHERE id = ?").run(JSON.stringify({ sessionId, fingerprint: "tools" }), id);
    const before = tools();
    t.store.setSessionInstructions(id, "told");
    await t.rollBack(id, t.points(id)[0].seq);
    expect(t.store.sessionInstructions(id)).toBeNull();
    expect(JSON.parse(tools())).toEqual({ sessionId: t.thread(id)!.sessionId, fingerprint: "tools", alike: [sessionId] });
    await t.undo(id);
    expect(tools()).toBe(before);
    expect(t.store.sessionInstructions(id)).toBe("told");
  });

  it("isn't reported to other threads as having done what was undone", async () => {
    const t = await setup();
    const id = await t.start(undefined, { prompt: "Build the red one" });
    await t.turn(id, undefined, "Make it blue instead");
    const [red] = t.points(id);
    const blue = t.backend.getEvents(id).findLast((e) => e.event.kind === "reply")!.seq;
    const latest = () => [t.store.listMessageEvents(id, 1)[0].seq, t.store.finalReply(id, t.store.lastSuccessfulEnd(id))];
    expect(latest()).toEqual([blue, blue]);
    await t.rollBack(id, red.seq);
    expect(latest()).toEqual([red.seq, red.seq]);
    expect(t.store.lastSuccessfulEnd(id)).toBe(red.resultSeq);
    expect(JSON.stringify(t.store.listMessageEvents(id, 50))).not.toContain("blue");
    // As of before the rollback, it still counts: a fork from then has it.
    expect(JSON.stringify([...t.store.recentEvents(id, blue)])).toContain("Make it blue instead");
    expect(JSON.stringify([...t.store.recentEvents(id, t.store.lastEventSequence(id))])).not.toContain("blue");
    await t.undo(id);
    expect(latest()).toEqual([blue, blue]);
  });

  it("takes what was undone out of the thread's headline and state", async () => {
    const t = await setup();
    const id = await t.start(undefined, { prompt: "Build the red one" });
    const [first] = t.backend.getEvents(id).filter((e) => e.event.kind === "reply").slice(-1);
    await t.turn(id, undefined, "Make it blue instead");
    t.store.appendEvent(id, { kind: "user", text: "never mind" });
    t.store.appendEvent(id, { kind: "interrupted" });
    expect(t.store.stoppedSinceMessage(id)).toBe(true);
    t.backend["lastTurnStopped"].add(id);
    await t.rollBack(id, t.points(id)[0].seq);
    expect([t.store.stoppedSinceMessage(id), t.backend["lastTurnStopped"].has(id)]).toEqual([false, false]);
    expect(t.thread(id)!.headline).toMatchObject({ seq: first.seq });
    await t.undo(id);
    expect(t.backend["lastTurnStopped"].has(id)).toBe(true);
  });

  it("keeps the folder of a project inside the repository, though its files all go", async () => {
    const t = await setup();
    const folder = join(t.backend.listProjects()[0].path, "pkg");
    mkdirSync(folder);
    const { id: projectId } = await t.backend.addProject(folder);
    const id = await t.start(undefined, { projectId });
    expect(realPath(t.cwd(id))).toBe(realPath(folder));
    await t.turn(id, write("a.txt", "one\n"));
    const [point] = t.points(id);
    await t.rollBack(id, point.seq);
    expect([existsSync(folder), read(folder, "a.txt")]).toEqual([true, null]);
    await t.undo(id);
    expect(read(folder, "a.txt")).toBe("one\n");
    // Also if Nimis closed just after they were deleted.
    vi.spyOn(t.store, "rollBack").mockImplementationOnce(() => {
      throw new Error("Killed.");
    });
    vi.spyOn(t.backend["turns"], "release").mockResolvedValue();
    await expect(t.rollBack(id, point.seq)).rejects.toThrow("Killed.");
    rmSync(folder, { recursive: true });
    await t.backend.shutdown();
    const u = await setup({ dir: t.dir });
    await u.backend.turnsRecorded();
    await u.undo(id);
    expect(read(folder, "a.txt")).toBe("one\n");
  });

  it("leaves a file alone that was too large then, and tells the agent, and keeps a model picked meanwhile", async () => {
    const t = await setup();
    const large = "x".repeat(MAX_FILE_BYTES + 1);
    const id = await t.start((cwd) => ["big.bin", "same.bin"].forEach((file) => write(file, large)(cwd)));
    await t.turn(id, write("big.bin", "small now"));
    const [point] = t.points(id);
    expect(await t.preview(id, point.seq)).toMatchObject({ files: [], left: ["big.bin"] });
    t.forkSession.mockImplementationOnce(async () => {
      await t.backend.setModel(id, "claude-opus-5-6");
      return "copy";
    });
    await t.rollBack(id, point.seq);
    expect(read(t.cwd(id), "big.bin")).toBe("small now");
    // One that's as it was isn't told of when undoing that, and one that changed or went is.
    const left = async () => t.preview(id, t.rolledBack(id)[0].seq).then((p) => (p.blocked === null ? p.left : p.blocked));
    expect(await left()).toEqual([]);
    write("same.bin", large + "y")(t.cwd(id));
    expect(await left()).toEqual(["same.bin"]);
    rmSync(join(t.cwd(id), "same.bin"));
    expect(await left()).toEqual(["same.bin"]);
    expect(t.thread(id)).toMatchObject({ model: "claude-opus-5-6", sessionId: "copy" });
    await t.turn(id, undefined, "go on");
    expect(t.sent.at(-1)).toMatch(/big\.bin[\s\S]*go on$/);
  });

  it("goes back over a provider switch, to the session of the provider that ran the turn", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    const claude = t.thread(id)!;
    await t.backend.switchProvider(id, { provider: "codex", model: MODELS.codex });
    await t.turn(id, write("a.txt", "two\n"));
    t.store.updateThread(id, { model: MODELS.codex });
    const codex = { ...t.thread(id)!, updatedAt: 0 };
    const [point] = t.points(id);
    expect(point.provider).toBe("claude");

    await t.backend.updateSettings({ providers: ["codex"] });
    await refused(t, id, point.seq, /Claude.* ran that turn, and only it can carry on from there/);
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    // Fork isn't offered there, so it isn't suggested.
    const merging = sh(t.cwd(id), "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD");
    writeFileSync(merging, "");
    await refused(t, id, point.seq, /Finish or cancel it first\.$/);
    rmSync(merging);
    expect(await t.preview(id, point.seq)).toMatchObject({ returnsTo: "claude" });
    await t.rollBack(id, point.seq);
    expect(t.thread(id)).toMatchObject({ provider: "claude", model: MODELS.claude });
    expect(t.forkSession).toHaveBeenCalledWith("claude", expect.anything(), expect.objectContaining({ sessionId: claude.sessionId }));
    expect(t.rolledBack(id)[0]).toMatchObject({ from: { provider: "codex", model: MODELS.codex }, provider: "claude", model: MODELS.claude });
    // So it has that model if it's switched again.
    expect(t.store.lastModelOn(id, "codex")).toBe(MODELS.codex);
    expect(await t.preview(id, t.rolledBack(id)[0].seq)).toMatchObject({ blocked: null, returnsTo: "codex" });

    await t.undo(id);
    expect({ ...t.thread(id)!, updatedAt: 0 }).toEqual(codex);
    await t.rollBack(id, point.seq);
    await t.turn(id, undefined, "carry on");
    expect(t.sent.at(-1)).toMatch(/rolled this thread back[\s\S]*carry on$/);
    expect(t.thread(id)?.provider).toBe("claude");
  });

  it("gives back a provider switch that no message had followed yet", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    await t.backend.switchProvider(id, { provider: "codex", model: MODELS.codex });
    const from = t.store.switchedFrom(id);
    expect(from).toBeTruthy();
    await t.rollBack(id, t.points(id)[0].seq);
    expect(t.store.switchedFrom(id)).toBeFalsy();
    await t.undo(id);
    expect(t.store.switchedFrom(id)).toEqual(from);
    expect(t.thread(id)?.provider).toBe("codex");
  });

  it("can still be undone after switching provider, which that takes back too", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    write("mine.txt", "edited since\n")(t.cwd(id));
    const before = { ...t.thread(id)!, updatedAt: 0 };
    await t.rollBack(id, t.points(id)[0].seq);
    await t.backend.switchProvider(id, { provider: "codex", model: MODELS.codex, effort: before.effort === "low" ? "high" : "low" });
    expect(await t.preview(id, t.rolledBack(id)[0].seq)).toMatchObject({ blocked: null, returnsTo: "claude" });
    await t.undo(id);
    expect([read(t.cwd(id), "a.txt"), read(t.cwd(id), "mine.txt")]).toEqual(["two\n", "edited since\n"]);
    expect({ ...t.thread(id)!, updatedAt: 0 }).toEqual(before);
    expect(t.rolledBack(id)[1]).toMatchObject({ undo: true, from: { provider: "codex" }, provider: "claude" });
    await t.turn(id, undefined, "carry on");
    expect(t.sent.at(-1)).toBe("carry on");
    expect(t.sessions.at(-1)).toBe(before.sessionId);
  });

  it("tells a session on another provider what was left on the branch and in the folder", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, (cwd) => void commit(cwd, "b.txt", "b\n", "Add b"));
    await t.rollBack(id, t.points(id)[0].seq);
    // A turn that fails may not have got it across.
    await t.turn(id, undefined, "fail");
    await t.backend.switchProvider(id, { provider: "codex", model: MODELS.codex });
    await t.turn(id, undefined, "go on");
    expect(t.sent.at(-1)).toMatch(/rolled this thread back to here[\s\S]*Add b[\s\S]*moved from Claude[\s\S]*go on$/);
    // Once: the fake's reply quotes it from then on.
    await t.backend.switchProvider(id, { provider: "claude", model: MODELS.claude });
    await t.turn(id, undefined, "and back");
    expect(t.sent.at(-1)).toMatch(/^From Nimis: Provider switch/);
  });

  it("tells the next session too, if the one on another provider was stopped first", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, (cwd) => void commit(cwd, "b.txt", "b\n", "Add b"));
    await t.rollBack(id, t.points(id)[0].seq);
    await t.backend.switchProvider(id, { provider: "codex", model: MODELS.codex });
    t.backend.sendMessage(id, "slow report");
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    await t.backend.switchProvider(id, { provider: "claude", model: MODELS.claude });
    await t.turn(id, undefined, "go on");
    expect(t.sent.at(-1)!.match(/rolled this thread back to here/g)).toHaveLength(1);
    expect(t.sent.at(-1)).toMatch(/rolled this thread back to here[\s\S]*Add b[\s\S]*moved from Codex[\s\S]*go on$/);
  });

  it("can still be undone after a notice from Nimis", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    await t.rollBack(id, t.points(id)[0].seq);
    t.store.appendEvent(id, { kind: "error", text: "Paused conflict resolution for acme/app#1." });
    await t.undo(id);
    expect(read(t.cwd(id), "a.txt")).toBe("two\n");
  });

  it("leaves what was undone out of a later handoff", async () => {
    const t = await setup();
    const id = await t.start(undefined, { prompt: "Build the red one" });
    await t.turn(id, undefined, "Make it blue instead");
    await t.rollBack(id, t.points(id)[0].seq);
    await t.turn(id, undefined, "Make it green instead");
    await t.backend.switchProvider(id, { provider: "codex", model: MODELS.codex });
    await t.turn(id, undefined, "go on");
    expect(t.sent.at(-1)).toMatch(/Build the red one[\s\S]*Make it green instead/);
    expect(t.sent.at(-1)).not.toContain("blue");
    // Also once the thread is too long for the handoff to have all of it.
    expect(t.store.assignmentMessages(id, 0, Number.MAX_SAFE_INTEGER).flatMap(({ event }) => (event.kind === "user" ? [event.text] : []))).not.toContain("Make it blue instead");
    expect([...t.store.userMessagesBetween(id, 0, Number.MAX_SAFE_INTEGER)].flatMap(({ event }) => (event.kind === "user" ? [event.text] : []))).not.toContain("Make it blue instead");
  });
});

describe("a rollback is refused", { timeout: 90_000 }, () => {
  it("for anything but an earlier turn that finished and was recorded", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"), "please fail");
    const [first] = t.points(id);
    expect(t.points(id)).toHaveLength(1);
    await refused(t, id, first.seq + 1, /earlier turn that finished with a reply/);
    await t.turn(id);
    const latest = t.backend.getEvents(id).findLast((e) => e.event.kind === "reply")!;
    await refused(t, id, latest.seq, /earlier turn that finished with a reply/);
    t.store.deleteTurnSnapshots([{ threadId: id, seq: first.resultSeq }]);
    await refused(t, id, first.seq, /weren't recorded then, or are no longer kept/);
  });

  it("while the thread is working or waiting, or something it started is", async () => {
    let finish = () => {};
    const t = await setup({ fake: { backgroundRuns: () => new Promise((resolve) => (finish = resolve)) } });
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    const [point] = t.points(id);
    const refuse = async (reason: RegExp) => {
      expect((await t.preview(id, point.seq)).blocked).toMatch(reason);
      await expect(t.rollBack(id, point.seq)).rejects.toThrow(reason);
      expect(read(t.cwd(id), "a.txt")).toBe("two\n");
      expect(t.rolledBack(id)).toEqual([]);
    };
    t.backend.sendMessage(id, "slow report");
    await refuse(/Wait for the turn to finish/);
    await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    await t.turn(id, undefined, "background");
    await refuse(/Background work is still running/);
    finish();
    await waitFor(() => t.results(id).length === 5 && t.statusOf(id) === "idle", "the background work's turn");
    await t.backend.settleThread(id);
    await refuse(/Unsettle this thread/);
    await t.backend.unsettleThread(id);
    await t.rollBack(id, point.seq);
    expect(read(t.cwd(id), "a.txt")).toBe("one\n");
  });

  it("if another thread is at work in the folder, or was since the turn", async () => {
    const t = await setup();
    const earlier = await t.start(undefined, { prompt: "earlier" });
    const id = await t.start(write("a.txt", "one\n"));
    const elsewhere = await t.start(undefined, { workspace: "worktree" });
    await t.turn(id, write("a.txt", "two\n"));
    const [point] = t.points(id);
    expect((await t.preview(id, point.seq)).blocked).toBeNull();
    let release: (() => void) | undefined;
    t.edits.push(() => new Promise((resolve) => (release = resolve)));
    t.backend.sendMessage(earlier, "more");
    await waitFor(() => !!release, "the other thread's turn");
    await refused(t, id, point.seq, /^The thread “.*” is working in this folder. You can use Fork from here instead/);
    release!();
    await t.idle(earlier, 2);
    await refused(t, id, point.seq, /^The thread “.*” has worked in this folder since then.*Fork from here/);
    const withheld = vi.spyOn(t.store, "isLocalOnly").mockImplementation((other) => other === earlier);
    await refused(t, id, point.seq, /^Another thread has worked in this folder since then/);
    withheld.mockRestore();
    // Its own folder is only its own.
    await t.turn(elsewhere, write("w.txt", "one\n"));
    await t.turn(elsewhere, write("w.txt", "two\n"));
    await t.rollBack(elsewhere, t.points(elsewhere)[0].seq);
    expect(read(t.cwd(elsewhere), "w.txt")).toBeNull();
  });

  it("if another thread was cut off after working there, or is itself being rolled back", async () => {
    const t = await setup();
    const other = await t.start();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    const [point] = t.points(id);
    t.backend["handoffs"].set(other, null);
    await refused(t, id, point.seq, /is working in this folder/);
    t.backend["handoffs"].delete(other);
    const { at } = t.store.turnSnapshot(id, point.resultSeq)!;
    t.store.appendEvent(other, { kind: "user", text: "go" });
    expect(t.store.workedAfter(other, at)).toBe(false);
    t.store.appendEvent(other, { kind: "reply", blocks: [{ type: "tool", id: "x", name: "Write", input: {} }] });
    await refused(t, id, point.seq, /has worked in this folder since then/);
  });

  it("if Commit & PR started while the conversation was copied, which can't start later either", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    const commitPr = () => t.backend.commitAndPr(id, { commitMessage: "x", title: "x", body: "", draft: false });
    t.forkSession.mockImplementationOnce(async () => {
      await expect(commitPr()).rejects.toThrow(/being rolled back/);
      t.backend["committing"].add(realPath(t.cwd(id)));
      return "copy";
    });
    await expect(t.rollBack(id, t.points(id)[0].seq)).rejects.toThrow(/Commit & PR is running/);
    expect([read(t.cwd(id), "a.txt"), t.rolledBack(id)]).toEqual(["two\n", []]);
  });

  it("if another thread has background work running there", async () => {
    let finish = () => {};
    const t = await setup({ fake: { backgroundRuns: () => new Promise((resolve) => (finish = resolve)) } });
    const other = await t.start(undefined, { prompt: "background" });
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    expect(t.statusOf(other)).toBe("idle");
    await refused(t, id, t.points(id)[0].seq, /is working in this folder/);
    finish();
  });

  it("if it couldn't be undone, since too much was committed", async () => {
    const t = await setup();
    const files = ["a.txt", "b.txt", "c.txt"];
    const id = await t.start((cwd) => files.forEach((file) => commit(cwd, file, "one\n")));
    await t.turn(id, (cwd) => {
      sh(cwd, "rm", "-q", ...files);
      sh(cwd, "commit", "-qm", "Remove them");
    });
    const limit = LIMITS.files;
    onTestFinished(() => void (LIMITS.files = limit));
    LIMITS.files = 2;
    await refused(t, id, t.points(id)[0].seq, /Too much has been committed since then.*Fork from here/);
    LIMITS.files = 3;
    expect((await t.preview(id, t.points(id)[0].seq)).blocked).toBeNull();
  });

  it.each([["while the session is copied", 0], ["just before the files are written", 2]] as const)("if another thread starts in the folder %s", async (_, check) => {
    const t = await setup();
    const other = await t.start();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    let release: (() => void) | undefined;
    const start = () => {
      t.edits.push(() => new Promise((resolve) => (release = resolve)));
      t.backend.sendMessage(other, "more");
    };
    if (check) afterCheck(t, check + 1, start); // The preview checks too.
    else t.forkSession.mockImplementationOnce(async () => {
      start();
      return "copy";
    });
    await expect(t.rollBack(id, t.points(id)[0].seq)).rejects.toThrow(/is working in this folder/);
    await waitFor(() => !!release, "the other thread's turn");
    release!();
    await t.idle(other, 2);
    expect(read(t.cwd(id), "a.txt")).toBe("two\n");
    expect([t.rolledBack(id), t.store.brokenRollbacks()]).toEqual([[], []]);
  });

  it("if the branch moved elsewhere, a merge is unfinished, or the thread is on another desktop", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"), { workspace: "worktree" });
    await t.turn(id, write("a.txt", "two\n"));
    const cwd = t.cwd(id);
    const [point] = t.points(id);
    writeFileSync(sh(cwd, "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"), sh(cwd, "rev-parse", "HEAD") + "\n");
    await refused(t, id, point.seq, /merge, rebase or similar/);
    rmSync(sh(cwd, "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"));
    sh(cwd, "commit", "-q", "--amend", "-m", "Rewritten");
    await refused(t, id, point.seq, /switched, rebased or reset.*Fork from here/);
    vi.spyOn(t.backend["desktops"], "threadDevice").mockReturnValue("Studio");
    await expect(t.preview(id, point.seq)).rejects.toThrow(/on Studio, and rolling back works only/);
    await expect(t.rollBack(id, point.seq)).rejects.toThrow(/on Studio/);
    vi.mocked(t.backend["desktops"].threadDevice).mockRestore();
    // It commits the whole checkout, whichever folder of it it's run in.
    t.backend["committing"].add(join(realPath(cwd), "packages"));
    sh(cwd, "commit", "-q", "--allow-empty", "-m", "x");
    expect((await t.preview(id, point.seq)).blocked).toMatch(/Commit & PR is running/);
    expect(read(cwd, "a.txt")).toBe("two\n");
  });
});

describe("around a rollback", { timeout: 90_000 }, () => {
  it("keeps queued messages, and those sent meanwhile, until the user resumes them", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    t.forkSession.mockImplementationOnce(() => {
      t.backend.sendMessage(id, "sent meanwhile");
      return forkFakeSession();
    });
    await t.rollBack(id, t.points(id)[0].seq);
    expect(t.queued(id)).toEqual(["sent meanwhile"]);
    expect(t.backend.getQueue(id).paused).toMatch(/rolled back. Resume/);
    expect(t.statusOf(id)).toBe("idle");
    await t.undo(id);
    expect(t.queued(id)).toEqual(["sent meanwhile"]);
    t.backend.resumeQueue(id);
    await t.idle(id, 3);
    expect(t.sent.at(-1)).toBe("sent meanwhile");
  });

  it("keeps a queue a failure paused waiting for the user once it rolls back, whatever succeeds later", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    t.backend.sendMessage(id, "slow apierror");
    t.backend.sendMessage(id, "queued");
    await waitFor(() => t.statusOf(id) === "error", "failed");
    expect(t.backend.getQueue(id).paused).toMatch(/continues/);
    await t.rollBack(id, t.points(id)[0].seq);
    await t.turn(id, write("a.txt", "three\n"));
    expect(t.statusOf(id)).toBe("idle");
    expect(t.queued(id)).toEqual(["queued"]);
    expect(t.backend.getQueue(id).paused).toMatch(/rolled back. Resume/);
  });

  it("lets only what the user typed mention files and run commands, in the queue it kept and after its note", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, (cwd) => void commit(cwd, "b.txt", "b\n", "Use @types/node"));
    t.backend.sendUserMessage(id, "slow work");
    t.backend.sendUserMessage(id, "Read @a.txt");
    t.backend.sendMessage(id, withSenderNote("/review @b.txt", id), id);
    t.backend.sendUserMessage(id, "/review @a.txt");
    expect(t.queued(id)).toHaveLength(3);
    await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    await t.rollBack(id, t.points(id)[0].seq);
    expect(t.queued(id)).toHaveLength(3);
    const before = t.plain.length;
    t.backend.resumeQueue(id);
    await waitFor(() => t.plain.length === before + 3 && t.statusOf(id) === "idle", "the queue");
    const [first, second, third] = t.plain.slice(before);
    // The note quotes a commit an agent named.
    expect(first).toMatch(/rolled this thread back to here[\s\S]*Use @ types\/node[\s\S]*Read @a\.txt$/);
    expect(second).toMatch(/^ \/review @ b\.txt/);
    expect(third).toBe("/review @a.txt");
  });

  it("goes by the input that's left to tell who led to the thread's work", async () => {
    const t = await setup();
    const id = await t.start();
    const first = t.store.directInputAt(id);
    expect(first).not.toBeNull();
    t.backend.sendUserMessage(id, "second");
    await t.idle(id, 2);
    expect(t.store.directInputAt(id)).toBeGreaterThan(first!);
    t.store.appendEvent(id, { kind: "user", text: "CI failed", fromUpdates: true });
    expect(t.store.lastInputFromUpdates(id)).toBe(true);
    // What the backend remembers of a turn the session started on those updates.
    const origin = t.backend as unknown as { reportOrigins: Map<string, object>; fromUpdates(id: string): boolean; directTurn(id: string): boolean };
    origin.reportOrigins.set(id, { directAt: null, fromUpdates: true });
    const told = () => [origin.fromUpdates(id), origin.directTurn(id)];
    expect(told()).toEqual([true, false]);
    await t.rollBack(id, t.points(id)[0].seq);
    expect(t.store.directInputAt(id)).toBe(first);
    expect(t.store.lastInputFromUpdates(id)).toBe(false);
    expect(told()).toEqual([false, true]);
  });

  it("still counts the usage of undone turns toward their PRs", async () => {
    const t = await setup({ fake: { turnCost: false } });
    const id = await t.start(write("a.txt", "one\n"));
    t.store.saveLink({ ...githubLink("o/r", "github-pr", 1), id: "l", threadId: id, role: "implementing", source: "auto", title: "PR", state: "open", pr: null, createdAt: Date.now(), updatedAt: Date.now(), dismissed: false });
    await t.turn(id, write("a.txt", "two\n"));
    const used = () => (t.store as unknown as { db: DatabaseSync }).db.prepare("SELECT provider, model, cost_usd FROM turn_usage WHERE thread_id = ? ORDER BY at").all(id);
    const before = used();
    expect(before).toHaveLength(2);
    await t.rollBack(id, t.points(id)[0].seq);
    expect(used()).toEqual(before);
    expect(t.store.findLink(id, "o/r#1")).toMatchObject({ state: "open", dismissed: false });
    await t.turn(id);
    // The copied session's cost starts again, so its turn isn't charged for the ones before it.
    expect(used()).toHaveLength(3);
    expect(used()[2].cost_usd).toBeCloseTo(Number(before[1].cost_usd));
    t.store.saveLink({ ...t.store.findLink(id, "o/r#1")!, state: "merged", updatedAt: Date.now() + 1 });
    const [pr] = t.backend.getPrOutcomes(0);
    expect(pr.work.reduce((sum, w) => sum + w.amount, 0)).toBeCloseTo(used().reduce((sum, u) => sum + Number(u.cost_usd), 0));
  });

  it("puts everything back if it fails partway", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    write("staged.txt", "x\n")(t.cwd(id));
    sh(t.cwd(id), "add", "staged.txt");
    const before = t.state(id);
    vi.spyOn(t.store, "rollBack").mockImplementationOnce(() => {
      expect(read(t.cwd(id), "a.txt")).toBe("one\n");
      throw new Error("The disk is full.");
    });
    await expect(t.rollBack(id, t.points(id)[0].seq)).rejects.toThrow("Rolling back failed, and everything is as it was. The disk is full.");
    expect(t.state(id)).toEqual(before);
    await t.rollBack(id, t.points(id)[0].seq);
    expect(read(t.cwd(id), "a.txt")).toBe("one\n");
  });

  it("says so in the timeline, and can be undone, if it can't put everything back", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, (cwd) => ["a.txt", "b.txt"].forEach((f) => write(f, "two\n")(cwd)));
    const { sessionId } = t.thread(id)!;
    vi.spyOn(t.store, "rollBack").mockImplementationOnce(() => {
      write("a.txt", "half wri")(t.cwd(id));
      throw new Error("The disk is full.");
    });
    t.forkSession.mockImplementationOnce(() => {
      t.backend.sendMessage(id, "sent meanwhile");
      return forkFakeSession();
    });
    await expect(t.rollBack(id, t.points(id)[0].seq)).rejects.toThrow(/You can undo this from the timeline. Rolling back stopped partway.*The disk is full/);
    expect(t.rolledBack(id)).toMatchObject([{ cutShort: expect.stringContaining("The disk is full.") }]);
    expect(t.thread(id)?.sessionId).toBe(sessionId);
    // It would run on half-restored files.
    expect(t.queued(id)).toEqual(["sent meanwhile"]);
    expect(t.backend.getQueue(id).paused).toMatch(/Undo it first/);
    // Windows were told while what Undo needs was still being recorded.
    const shown = t.events.findLast((e) => e.type === "queue-updated" && e.queue.threadId === id);
    expect(shown).toMatchObject({ queue: { paused: expect.stringMatching(/Undo it first/) } });
    await t.undo(id);
    expect([read(t.cwd(id), "a.txt"), read(t.cwd(id), "b.txt")]).toEqual(["two\n", "two\n"]);
    t.backend.resumeQueue(id);
    await t.idle(id, 3);
    expect(t.sent.at(-1)).toBe("sent meanwhile");
  });

  it("has kept what it needs for Undo before it writes any file", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    const turns = t.backend["turns"];
    const hold = turns.hold.bind(turns);
    const seen: unknown[] = [];
    vi.spyOn(turns, "hold").mockImplementation(async (...args) => {
      await hold(...args);
      // With a ref, so git keeps it.
      const kept = t.refs(id).map((ref) => sh(t.cwd(id), "rev-parse", ref));
      seen.push(read(t.cwd(id), "a.txt"), t.store.brokenRollbacks(), kept.includes(t.store.turnSnapshot(id, 0)!.start!));
    });
    await t.rollBack(id, t.points(id)[0].seq);
    expect(seen).toEqual(["two\n", [id], true]);
    expect([read(t.cwd(id), "a.txt"), t.store.brokenRollbacks()]).toEqual(["one\n", []]);
  });

  it.each(["the user", "an agent the user asked"])("goes on from half-restored files if %s resumes the queue", async (who) => {
    const t = await setup();
    const agent = await t.start(undefined, { workspace: "worktree" });
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    write("mine.txt", "before\n")(t.cwd(id));
    vi.spyOn(t.store, "rollBack").mockImplementationOnce(() => {
      write("a.txt", "half wri")(t.cwd(id));
      write("mine.txt", "before\n")(t.cwd(id));
      throw new Error("The disk is full.");
    });
    await expect(t.rollBack(id, t.points(id)[0].seq)).rejects.toThrow(/stopped partway/);
    t.backend.sendMessage(id, "go on");
    t.backend.sendMessage(id, "and then this");
    expect(t.results(id)).toHaveLength(2);
    if (who === "the user") t.backend.resumeQueue(id);
    else {
      const tools = nimisMcp(t.backend, agent);
      const { revision } = JSON.parse((await tools.call("get_queue", { threadId: id })).content[0].text);
      const resume = (userRequested: boolean) => tools.call("resume_queue", { threadId: id, revision, userRequested });
      expect((await resume(false)).content[0].text).toMatch(/did not create this pause/);
      const resumed = await resume(true);
      expect(resumed.isError, resumed.content[0].text).toBeFalsy();
    }
    await t.idle(id, 4);
    expect(t.sent.slice(-2)).toEqual(["go on", "and then this"]);
    await expect(t.preview(id, t.rolledBack(id)[0].seq)).resolves.toMatchObject({ blocked: expect.stringMatching(/moved on/) });
    // The half-written one isn't as Nimis or the thread left it either.
    expect(await t.preview(id, t.points(id)[0].seq)).toMatchObject({ blocked: null, between: ["a.txt", "mine.txt"] });
  });

  it.each(["a queued message was sent by itself", "its record expired"])("doesn't tell the user to undo once %s", async (why) => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    vi.spyOn(t.store, "rollBack").mockImplementationOnce(() => {
      write("a.txt", "half wri")(t.cwd(id));
      throw new Error("The disk is full.");
    });
    await expect(t.rollBack(id, t.points(id)[0].seq)).rejects.toThrow(/stopped partway/);
    const [{ seq }] = t.rolledBack(id);
    t.backend.sendMessage(id, "go on");
    t.backend.sendMessage(id, "and then this");
    expect(t.backend.getQueue(id).paused).toMatch(/Undo it first/);
    if (why === "its record expired") {
      t.store.saveTurnSnapshot({ ...t.store.turnSnapshot(id, seq)!, at: Date.now() - KEEP_MS - 1 });
      t.backend["turns"].clean();
      await t.backend.turnsRecorded();
      expect(t.queued(id)).toEqual(["go on", "and then this"]);
    } else {
      await t.backend.sendQueuedMessage(t.backend.getQueue(id).items[0].id, "now");
      await t.idle(id, 3);
      expect(t.queued(id)).toEqual(["and then this"]);
    }
    expect((await t.preview(id, seq)).blocked).toMatch(/moved on|no longer kept/);
    if (why === "a queued message was sent by itself") {
      const shown = t.events.findLast((e) => e.type === "queue-updated" && e.queue.threadId === id);
      expect(shown).toMatchObject({ queue: { paused: expect.stringMatching(/can't be undone now/) } });
    }
    expect(t.backend.getQueue(id).paused).toBe("Rolling back stopped partway and can't be undone now. Resume to go on with the files as they are.");
    t.backend.resumeQueue(id);
    await t.idle(id, 4);
    expect(t.sent.at(-1)).toBe("and then this");
  });

  it("is done, and can be undone, though git couldn't keep a record of what it changed", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const folder = join(sh(t.cwd(id), "rev-parse", "--path-format=absolute", "--git-common-dir"), "refs/nimis/checkpoints", id);
    const release = vi.spyOn(t.store, "rollBack").mockImplementationOnce((...args) => {
      release.mockRestore();
      // Nothing can be written there from now on.
      chmodSync(folder, 0o555);
      return t.store.rollBack(...args);
    });
    await t.rollBack(id, t.points(id)[0].seq);
    chmodSync(folder, 0o755);
    expect(warned).toHaveBeenCalledWith(expect.stringMatching(/Couldn't record the rollback/));
    warned.mockRestore();
    expect(read(t.cwd(id), "a.txt")).toBe("one\n");
    await t.undo(id);
    expect(read(t.cwd(id), "a.txt")).toBe("two\n");
  });

  it("lets nothing run on half-restored files, nor another rollback start from them", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    const [point] = t.points(id);
    vi.spyOn(t.store, "rollBack").mockImplementationOnce(() => {
      write("a.txt", "half wri")(t.cwd(id));
      throw new Error("The disk is full.");
    });
    await expect(t.rollBack(id, point.seq)).rejects.toThrow(/stopped partway/);
    expect(t.thread(id)).toMatchObject({ status: "error", error: expect.stringContaining("The disk is full.") });
    await refused(t, id, point.seq, /stopped partway. Undo that first/);
    // Neither a new session nor a notice makes the files whole.
    expect(t.backend.previewProviderSwitch(id, "codex").blocked).toMatch(/stopped partway. Undo that first/);
    await expect(t.backend.switchProvider(id, { provider: "codex" })).rejects.toThrow(/Undo that first/);
    await expect(t.backend.commitAndPr(id, { commitMessage: "x", title: "x", body: "", draft: false })).rejects.toThrow(/Undo that first/);
    t.store.appendEvent(id, { kind: "error", text: "acme/app#1 still conflicts after three attempts." });
    // Nothing was queued then, so there was no queue to pause.
    expect(t.backend.getQueue(id).paused).toBeNull();
    t.backend["deliverMessage"](id, "From Nimis: checks failed.", { unsnooze: false, note: true });
    t.backend.sendMessage(id, "and this");
    expect(t.queued(id)).toEqual(["From Nimis: checks failed.", "and this"]);
    expect(t.backend.getQueue(id).paused).toMatch(/Undo it first/);
    expect(() => t.backend["deliverMessage"](id, "now", { unsnooze: false, steer: true })).not.toThrow();
    expect(t.queued(id)).toHaveLength(3);
    expect(t.results(id)).toHaveLength(2);
    await t.undo(id);
    expect(t.thread(id)).toMatchObject({ status: "idle", error: null });
    expect(read(t.cwd(id), "a.txt")).toBe("two\n");
    expect(t.results(id)).toHaveLength(2);
    t.backend.resumeQueue(id);
    await t.idle(id, 5);
    // Then it's an ordinary thread again.
    await t.turn(id, undefined, "straight to the agent");
  });

  it("keeps the first Undo if Nimis closed during it", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    write("mine.txt", "edited since\n")(t.cwd(id));
    const { sessionId } = t.thread(id)!;
    t.forkSession.mockImplementationOnce(() => {
      t.backend.sendMessage(id, "waiting");
      return forkFakeSession();
    });
    await t.rollBack(id, t.points(id)[0].seq);
    expect(t.backend.getQueue(id).paused).toMatch(/was rolled back/);
    await t.backend.switchProvider(id, { provider: "codex", model: MODELS.codex });
    vi.spyOn(t.store, "undoRollback").mockImplementationOnce(() => {
      throw new Error("Killed.");
    });
    vi.spyOn(t.backend["turns"], "release").mockResolvedValue();
    await expect(t.undo(id)).rejects.toThrow("Killed.");
    write("a.txt", "two\n")(t.cwd(id));
    await t.backend.shutdown();

    const u = await setup({ dir: t.dir });
    await u.backend.turnsRecorded();
    const [first, stopped] = u.rolledBack(id);
    expect(stopped.cutShort).toMatch(/Nimis closed while/);
    await refused(u, id, first.seq, /stopped partway. Undo that first/);
    expect([u.queued(id), u.backend.getQueue(id).paused]).toEqual([["waiting"], expect.stringMatching(/Undo it first/)]);
    // The thread stays where it was, on the provider it was switched to.
    expect(await u.preview(id, stopped.seq)).toMatchObject({ blocked: null, returnsTo: null });
    await u.undo(id);
    expect([read(u.cwd(id), "a.txt"), read(u.cwd(id), "mine.txt"), u.thread(id)?.provider]).toEqual(["one\n", null, "codex"]);
    expect(await u.preview(id, first.seq)).toMatchObject({ blocked: null, returnsTo: "claude" });
    await u.rollBack(id, first.seq);
    expect([read(u.cwd(id), "a.txt"), read(u.cwd(id), "mine.txt"), u.thread(id)?.sessionId]).toEqual(["two\n", "edited since\n", sessionId]);
    await u.turn(id, undefined, "carry on");
    expect(u.sent).toEqual(["carry on"]);
  });

  it("can be undone after a commit, without staging anything, and if what it changed couldn't be recorded", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    const cwd = t.cwd(id);
    await t.turn(id, write("a.txt", "two\n"));
    sh(cwd, "add", "a.txt");
    const turns = t.backend["turns"] as unknown as { capture(id: string): Promise<unknown> };
    const capture = vi.spyOn(turns, "capture").mockRejectedValueOnce(new Error("Git failed."));
    await t.rollBack(id, t.points(id)[0].seq);
    expect(capture).toHaveBeenCalled();
    expect(t.backend.turnChanges(id)[0]).toMatchObject({ since: "rollback", problem: expect.any(String) });
    commit(cwd, "mine.txt", "since\n");
    await t.undo(id);
    expect([read(cwd, "a.txt"), read(cwd, "mine.txt")]).toEqual(["two\n", null]);
    expect(sh(cwd, "diff", "--cached", "--name-only")).toBe("");
  });

  it.each(["partway", "before recording", "while recording"] as const)("can be undone if Nimis closed %s, files and conversation both", async (when) => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    const { sessionId } = t.thread(id)!;
    const turns = t.backend["turns"];
    const [point] = t.points(id);
    if (when === "partway") {
      // Killed with a file written: nothing after that happens.
      vi.spyOn(t.store, "rollBack").mockImplementationOnce(() => {
        throw new Error("Killed.");
      });
      vi.spyOn(turns, "release").mockResolvedValue();
      vi.spyOn(t.backend as unknown as { drainQueue(): void }, "drainQueue").mockReturnValue();
      t.forkSession.mockImplementationOnce(() => {
        t.backend.sendMessage(id, "sent meanwhile");
        return forkFakeSession();
      });
      await expect(t.rollBack(id, point.seq)).rejects.toThrow("Killed.");
      write("a.txt", "one\n")(t.cwd(id));
      // The user goes on working while it's closed.
      write("mine.txt", "mine\n")(t.cwd(id));
    } else {
      if (when === "before recording") vi.spyOn(turns, "rolledBack").mockResolvedValue();
      // Its row is saved, but what `hold` kept is still there.
      else vi.spyOn(turns as unknown as { remove(): Promise<void> }, "remove").mockResolvedValue();
      await t.rollBack(id, point.seq);
      expect(t.thread(id)?.sessionId).not.toBe(sessionId);
    }
    expect(t.store.brokenRollbacks()).toEqual([id]);
    await t.backend.shutdown();

    const u = await setup({ dir: t.dir });
    await u.backend.turnsRecorded();
    expect(u.store.brokenRollbacks()).toEqual([]);
    expect(u.rolledBack(id)).toHaveLength(1);
    expect(u.rolledBack(id)[0].cutShort ?? "").toMatch(when === "partway" ? /Nimis closed while/ : /^$/);
    if (when === "partway") {
      u.backend.sendMessage(id, "sent after");
      expect([u.queued(id), u.sent]).toEqual([["sent meanwhile", "sent after"], []]);
      expect(u.backend.getQueue(id).paused).toMatch(/Undo it first/);
    }
    expect(await u.preview(id, u.rolledBack(id)[0].seq)).toMatchObject({ between: when === "partway" ? ["mine.txt"] : [] });
    await u.undo(id);
    expect(read(u.cwd(id), "a.txt")).toBe("two\n");
    expect(u.thread(id)?.sessionId).toBe(sessionId);
  });

  it("still knows whose edits those made while Nimis was closed are, once the thread went on", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    vi.spyOn(t.backend["turns"], "rolledBack").mockResolvedValue();
    await t.rollBack(id, t.points(id)[0].seq);
    write("mine.txt", "mine\n")(t.cwd(id));
    await t.backend.shutdown();
    const u = await setup({ dir: t.dir });
    await u.backend.turnsRecorded();
    await u.turn(id, write("a.txt", "three\n"));
    expect(await u.preview(id, u.points(id)[0].seq)).toMatchObject({ files: [{ path: "a.txt" }, { path: "mine.txt" }], between: ["mine.txt"] });
  });

  it("can still be undone after git has cleaned up", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    const cwd = t.cwd(id);
    await t.turn(id, write("a.txt", "two\n"));
    write("staged.txt", "staged\n")(cwd);
    sh(cwd, "add", "staged.txt");
    write("staged.txt", "and edited\n")(cwd);
    await t.rollBack(id, t.points(id)[0].seq);
    sh(cwd, "reflog", "expire", "--expire=now", "--all");
    sh(cwd, "gc", "-q", "--prune=now");
    await t.undo(id);
    expect([read(cwd, "a.txt"), read(cwd, "staged.txt"), sh(cwd, "show", ":staged.txt")]).toEqual(["two\n", "and edited\n", "staged"]);
  });

  it("removes what it kept when the thread is deleted", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    await t.rollBack(id, t.points(id)[0].seq);
    const cwd = t.cwd(id);
    expect(t.refs(id)).toHaveLength(3);
    await t.backend.deleteThread(id, false);
    await t.backend.turnsRecorded();
    expect(sh(cwd, "for-each-ref", "refs/nimis")).toBe("");
    expect(read(cwd, "a.txt")).toBe("one\n");
  });

  it("only takes in a thread in a folder of the checkout, not one around it", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    mkdirSync(join(t.cwd(id), "packages"));
    await t.turn(id, write("a.txt", "two\n"));
    const [point] = t.points(id);
    const free = t.backend.rollbacks["checkFree"].bind(t.backend.rollbacks);
    const target = t.backend.rollbacks["target"](id, point.seq);
    const other = { ...t.thread(id)!, id: "other", title: "Inner", cwd: join(t.cwd(id), "packages") };
    vi.spyOn(t.store, "listThreads").mockReturnValue([other]);
    vi.spyOn(t.store, "workedAfter").mockReturnValue(true);
    vi.spyOn(t.backend["rollbacks"]["host"], "working").mockReturnValue(false);
    expect(() => free(target, t.cwd(id))).toThrow(/“Inner” has worked/);
    // Nor one in a worktree of its own, wherever that is.
    vi.spyOn(t.store, "listThreads").mockReturnValue([{ ...other, worktreePath: other.cwd }]);
    expect(() => free(target, t.cwd(id))).not.toThrow();
    vi.spyOn(t.store, "listThreads").mockReturnValue([{ ...other, cwd: join(t.cwd(id), "..") }]);
    expect(() => free(target, t.cwd(id))).not.toThrow();
  });
});
