// Private threads an earlier Nimis left (see NimisApi.listPrivateThreads): withheld until the user keeps or deletes each.
import type { Titler } from "./titler";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { githubLink } from "@shared/links";
import { localEvent } from "@shared/privacy";
import { NO_PROJECT, type CreateThreadInput, type Thread } from "@shared/types";
import { legacyPrivateAssistant, legacyPrivateChat, makeBackend, makeProject, sh, tempDir, waitFor, withhold } from "../test/helpers";
import { MIGRATIONS, Store } from "./db";
import { removeIncognitoLeftovers } from "./incognitoLeftovers";
import { hours, night } from "../test/quietHours";
import { nimisMcp } from "./mcp";
import { THREAD_UNAVAILABLE } from "./mcpInspection";
import { PairedThreads } from "./pairedThreads";

type Made = Awaited<ReturnType<typeof makeProject>>;

/** A thread whose first turn ended before it was withheld. */
async function finished(t: Made, input: Partial<CreateThreadInput> & { prompt: string }) {
  const { id } = await t.backend.createThread({ projectId: t.project.id, workspace: "local", ...input, fromUser: true });
  await waitFor(() => t.results(id).length === 1, "turn");
  await t.backend.turnsRecorded();
  return withhold(t.store, id);
}

describe("a withheld private thread", () => {
  it("is out of every list, lookup, search and tool, both ways", async () => {
    const t = await makeProject();
    const { backend, store, project } = t;
    const ordinary = await backend.createThread({ projectId: project.id, prompt: "hello", workspace: "local", fromUser: true });
    await waitFor(() => t.results(ordinary.id).length === 1, "turn");
    const hidden = await finished(t, { projectId: NO_PROJECT, prompt: "secretWord512" });
    expect(backend.listThreads().map(x => x.id)).toEqual([ordinary.id]);
    expect(backend.getThread(hidden.id)).toBeUndefined();
    expect(backend.searchThreads("secretWord512")).toEqual([]);
    expect(() => backend.getStorage({ threadId: hidden.id })).toThrow("Unknown thread.");
    expect(localEvent({ type: "thread-updated", thread: hidden }, store)).toBe(true);
    for (const control of [true, false]) expect(JSON.stringify(new PairedThreads(backend, store, control).directory())).not.toContain(hidden.id);
    const own = nimisMcp(backend, hidden.id);
    const tools = own.server().tools.map(tool => tool.name as Parameters<typeof own.call>[0]);
    expect(tools.length).toBeGreaterThan(20);
    for (const name of tools) {
      // Arguments are checked first, which tells the caller nothing about any thread.
      const result = await own.call(name, { threadId: ordinary.id }) as { isError?: boolean; content: { text: string }[] };
      expect(result.isError, name).toBe(true);
      expect(result.content[0].text, name).not.toContain(ordinary.title);
    }
    expect(await own.call("get_thread", { threadId: ordinary.id })).toMatchObject({ content: [{ text: "Thread unavailable." }] });
    const other = nimisMcp(backend, ordinary.id);
    expect(JSON.stringify(await other.call("list_threads", {}))).not.toContain(hidden.id);
    // A mixed request fails validation before the target lookup, even for a withheld thread.
    const mixed = { title: "x", events: ["finished"] };
    const invalid = await other.call("rename_thread", { threadId: hidden.id, ...mixed });
    expect(invalid).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Unrecognized key") }] });
    expect(invalid).toEqual(await other.call("rename_thread", { threadId: ordinary.id, ...mixed }));
    for (const name of ["get_thread", "get_events", "send_message", "watch_thread", "rename_thread", "settle_thread", "answer_approval", "answer_question", "interrupt_thread"] as const) {
      const args = name === "interrupt_thread" ? { pauseQueue: true } : name === "send_message" ? { text: "x" } : name === "watch_thread" ? { events: ["finished"] }
        : name === "rename_thread" ? { title: "x" }
        : { text: "x", title: "x", events: ["finished"], approvalId: "a", allow: true, answers: {} };
      expect(await other.call(name, { threadId: hidden.id, ...args }))
        .toMatchObject({ isError: true, content: [{ text: name === "get_events" ? THREAD_UNAVAILABLE : "Thread unavailable." }] });
    }
    await backend.shutdown();
  });

  it("can't be made any more, so an older client asking for one gets nothing instead of an ordinary thread", async () => {
    const t = await makeProject();
    for (const privacy of ["private", "incognito"]) {
      await expect(t.backend.createThread({ projectId: t.project.id, prompt: "x", workspace: "local", fromUser: true, privacy } as never)).rejects.toThrow(/unavailable/);
    }
    expect(t.store.listThreads(undefined, true)).toEqual([]);
    await t.backend.shutdown();
  });

  it("keeps its project from being removed, its links and name to itself, and out of ordinary positions", async () => {
    const t = await makeProject();
    const { backend, store, project } = t;
    const ordinary = await backend.createThread({ projectId: project.id, prompt: "review", workspace: "local", fromUser: true });
    await waitFor(() => t.results(ordinary.id).length === 1, "turn");
    const hidden = await finished(t, { prompt: "review" });
    await expect(backend.removeProject(project.id)).rejects.toThrow(/private threads/);
    // It works in the project's own folder, which stays free for other projects and worktrees.
    expect(store.protectedFolders()).not.toContain(project.path);
    const links = (id: string) => store["db"].prepare("SELECT COUNT(*) AS n FROM thread_links WHERE thread_id = ?").get(id)?.n;
    // As if each thread's prompt, branch or tool call named the PR.
    const found = { ...githubLink("acme/widgets", "github-pr", 7), role: "reviewing" as const };
    const internals = backend["threadLinks"];
    for (const x of [ordinary, hidden]) internals.detectLinks(x.id, () => ({ links: [found], jiraSite: null }));
    await waitFor(() => links(ordinary.id) === 1, "the ordinary thread's link");
    expect(internals.saveLinks(hidden.id, [found], "agent")).toEqual([]);
    // Nor does one teach Nimis its Jira site.
    internals.detectLinks(hidden.id, () => ({ links: [], jiraSite: "acme.atlassian.net" }));
    expect(JSON.stringify(backend.getSettings())).not.toContain("acme.atlassian.net");
    await expect(backend.addLink(hidden.id, "https://github.com/acme/widgets/pull/7")).rejects.toThrow(/unavailable/);
    expect(links(hidden.id)).toBe(0);
    const retitle = vi.spyOn(backend as unknown as { retitle: (id: string, force: boolean) => Promise<boolean> }, "retitle");
    await backend.regenerateOpenTitles();
    // Forced ones only: its first turn's own rename may still end here.
    const forced = retitle.mock.calls.filter(([, force]) => force).map(([id]) => id);
    expect(forced).toEqual([ordinary.id]);
    const later = await backend.createThread({ projectId: project.id, prompt: "hi", workspace: "local", fromUser: true });
    backend.reorderThreads(project.id, [ordinary.id, hidden.id, later.id]);
    // Whole and gapless, so they reveal nothing.
    expect(backend.listThreads(project.id).map(x => [x.id, x.position])).toEqual([[ordinary.id, 1], [later.id, 2]]);
    await backend.shutdown();
  });

  it("keeps its approvals, tasks, names being written and changes out of shared lists", async () => {
    // Background tasks keep running, and names keep being written, until the test ends.
    const titler = { generate: (_context: unknown, signal: AbortSignal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("Stopped.")))) } as unknown as Titler;
    const t = await makeProject({ titler, fake: { backgroundRuns: () => new Promise(() => {}) }, backend: { branchNameWaitMs: 50 } });
    const { backend, store, project } = t;
    const make = (prompt: string, workspace: "local" | "worktree" = "local") =>
      backend.createThread({ projectId: project.id, prompt, workspace, permissionMode: prompt === "question" ? "auto" : "bypassPermissions", fromUser: true });
    const [asking, tasks, files] = [await make("question"), await make("background"), await make("localfiles", "worktree")];
    const lists = () => JSON.stringify([backend.pendingApprovals(), backend.liveTasks(), backend.titlingThreads(), backend.compactingThreads(), backend.changeTotals()]);
    await waitFor(() => backend.pendingApprovals().some(a => a.threadId === asking.id) && tasks.id in backend.liveTasks()
      && backend.titlingThreads().includes(tasks.id) && files.id in backend.changeTotals(), "one of each");
    for (const { id } of [asking, tasks, files]) withhold(store, id);
    for (const { id } of [asking, tasks, files]) {
      expect(lists()).not.toContain(id);
      for (const control of [true, false]) expect(JSON.stringify(new PairedThreads(backend, store, control).directory())).not.toContain(id);
    }
    await backend.shutdown();
  });

  it("can't put anything on the dashboard, which phones read as a whole", async () => {
    const t = await makeProject();
    const { backend, store, project } = t;
    const { id } = await backend.createThread({ projectId: project.id, prompt: "question", workspace: "local", permissionMode: "auto", fromUser: true });
    await waitFor(() => backend.pendingApprovals().some((a) => a.threadId === id), "its question");
    withhold(store, id);
    const option = (label: string) => ({ label, consequence: `${label} it.` });
    const args = { question: "Which list?", context: "The guest list is long.", options: [option("Hide"), option("Show")], recommended: "Hide", why: "It's shorter.", held: "The list" };
    const ask = (threadId: string) => nimisMcp(backend, threadId).call("ask_user", { ...args, userRequested: true });
    expect(await ask(id)).toMatchObject({ isError: true, content: [{ text: "Thread unavailable." }] });
    expect(backend.dashboard.snapshot().items).toEqual([]);
    // The same call works for a thread that isn't private.
    const ordinary = await backend.createThread({ projectId: project.id, prompt: "question", workspace: "local", permissionMode: "auto", fromUser: true });
    await waitFor(() => backend.pendingApprovals().some((a) => a.threadId === ordinary.id), "the other question");
    expect(await ask(ordinary.id)).not.toHaveProperty("isError");
    expect(backend.dashboard.snapshot().items).toMatchObject([{ threadId: ordinary.id }]);
    await backend.shutdown();
  });

  it("sends nothing to the phone and stays out of other threads' recaps", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
    const t = await makeProject({ backend: { fetch, now: () => night } });
    const { backend, project } = t;
    await backend.updateSettings({ ntfyTopic: "test", phoneQuietHours: hours });
    const ordinary = await backend.createThread({ projectId: project.id, prompt: "hello", workspace: "local", fromUser: true });
    await waitFor(() => t.results(ordinary.id).length === 1, "turn");
    const hidden = await finished(t, { prompt: "secretWord777" });
    fetch.mockClear();
    const seen = t.events.length;
    await backend.notifyUser(ordinary.id, { message: "visibleNote" }, true);
    await expect(backend.notifyUser(hidden.id, { message: "secretNote" }, true)).rejects.toThrow();
    await backend.updateSettings({ phoneQuietHours: { ...hours, enabled: false } });
    expect(JSON.stringify(fetch.mock.calls)).toContain("visibleNote");
    const shared = JSON.stringify([fetch.mock.calls, t.events.slice(seen).filter(e => !localEvent(e, t.store))]);
    for (const value of [hidden.id, "secretWord777", "secretNote"]) expect(shared).not.toContain(value);
    await backend.shutdown();
  });

  // An earlier version could have given up on the setup before the update.
  it.each(["creating", "error"] as const)("keeps a worktree it was cut off creating, left at %s, until the user deletes it", async (status) => {
    const t = await makeProject();
    const { repo, store, dir } = t;
    const { id } = await finished(t, { prompt: "hello" });
    await t.backend.shutdown();
    const path = join(realpathSync(dir), "half-made");
    sh(repo, "worktree", "add", "-q", "-b", "test/half-made", path);
    const db = new Store(store.file);
    db.updateThread(id, { status, ...(status === "error" && { error: "Setting it up again failed: disk full. Delete the thread and start a new one." }) });
    db.setSetting("pendingWorktrees", { [id]: { branch: "test/half-made", worktreePath: path } });
    db["db"].close();

    const u = await makeBackend(dir);
    await u.backend.resumeInterrupted();
    // Nobody else may use or clean it up, and the prompt says it's there.
    expect(u.store.protectedFolders()).toContain(path);
    expect((await u.backend.listPrivateThreads()).threads).toMatchObject([{ id, worktree: { path, atRisk: null } }]);
    expect(u.store.getThread(id)!.error).toMatch(status === "error" ? /disk full\. Its worktree may be incomplete\. Delete the thread and start a new one\.$/ : /may be incomplete/);
    // Git won't remove a locked one. The thread stays until it's deleted without it.
    sh(repo, "worktree", "lock", path);
    await expect(u.backend.deleteThread(id, true)).rejects.toThrow(/locked/);
    expect((await u.backend.listPrivateThreads()).threads).toMatchObject([{ id, leftover: null, worktree: { path } }]);
    sh(repo, "worktree", "unlock", path);
    await u.backend.deleteThread(id, true);
    expect([existsSync(path), sh(repo, "branch", "--list", "test/half-made").trim()]).toEqual([false, ""]);
    await u.backend.shutdown();
  });

  it("doesn't take back a worktree that deleting it left in part", async () => {
    const t = await makeProject();
    const { id } = await finished(t, { prompt: "hello" });
    await t.backend.shutdown();
    const left = "The worktree was only partly removed: some files are left.";
    const db = new Store(t.store.file);
    db.updateThread(id, { status: "error", error: left, cleanupBlocked: left });
    db.setSetting("pendingWorktrees", { [id]: { branch: "test/half-made", worktreePath: realpathSync(t.dir) } });
    db["db"].close();
    const u = await makeBackend(t.dir);
    expect((await u.backend.listPrivateThreads()).threads).toMatchObject([{ id, leftover: left, worktree: null }]);
    expect(u.store.getThread(id)!.error).toBe(left);
    await u.backend.shutdown();
  });

  it("isn't resumed, set up or sent its queue at startup", async () => {
    const t = await makeProject();
    const { backend, store, dir } = t;
    const made: Thread[] = [];
    for (let i = 0; i < 4; i++) made.push(await finished(t, { prompt: "hello" }));
    const [running, creating, waiting, snoozed] = made;
    const visible = await backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", fromUser: true });
    await waitFor(() => t.results(visible.id).length === 1, "turn");
    await backend.shutdown();
    // As a crash in the middle of a turn, or of setting a worktree up, leaves them.
    const db = new Store(store.file);
    for (const { id } of [running, visible]) {
      db.updateThread(id, { status: "running" });
      db.appendEvent(id, { kind: "user", text: "carry on", uuid: crypto.randomUUID(), fromUser: true });
    }
    db.updateThread(creating.id, { status: "creating" });
    // Its turn had ended, with a command still running in the background.
    db.setSetting("backgroundTasks", { [waiting.id]: { tasks: [{ id: "b", type: "local_bash", description: "npm run dev" }], turnEnded: true } });
    // Its snooze ended while Nimis was closed.
    db.updateThread(snoozed.id, { snoozedUntil: 1 });
    // This one's ends while it's open.
    db.updateThread(waiting.id, { snoozedUntil: Date.now() + 60_000 });
    for (const { id } of made) db.enqueue({ id: "q-" + id, threadId: id, text: "next", fromUser: true, attachments: [], createdAt: 1 });
    db["db"].close();

    let ahead = 0;
    const u = await makeBackend(dir, { backend: { now: () => Date.now() + ahead } });
    await u.backend.resumeInterrupted();
    await waitFor(() => u.results(visible.id).length === 2, "the ordinary thread to resume");
    expect(u.store.getThread(waiting.id)!.snoozedUntil).not.toBeNull();
    ahead = 120_000;
    u.backend.wakeSnoozed();
    expect(u.runnerThreads.map(r => r.id)).toEqual([visible.id]);
    expect([u.statusOf(running.id), u.statusOf(creating.id)]).toEqual(["idle", "error"]);
    for (const { id } of [snoozed, waiting]) expect(u.store.getThread(id)!.snoozedUntil).toBeNull();
    expect(u.events.filter(e => made.some(m => JSON.stringify(e).includes(m.id)) && !localEvent(e, u.store))).toEqual([]);
    for (const { id } of made) expect(u.backend.getQueue(id)).toMatchObject({ paused: expect.any(String), items: [{ text: "next" }] });
    // Each says how the quit cut it off.
    expect(u.backend.getEvents(running.id).at(-1)!.event).toMatchObject({ kind: "error", text: expect.stringMatching(/during this turn/) });
    expect(u.backend.getEvents(waiting.id).at(-1)!.event).toMatchObject({ kind: "error", text: expect.stringMatching(/background tasks were running/) });
    await u.backend.turnsRecorded();
    for (const { id } of made) expect([u.store.turnSnapshot(id, 0), ...u.store.turnSnapshots(id)]).toEqual([undefined]);
    expect(() => u.backend.sendMessage(running.id, "hello again")).toThrow("Thread unavailable.");
    // Kept, it still waits for the user.
    u.backend.keepPrivateThread(running.id);
    expect(u.backend.getQueue(running.id)).toMatchObject({ paused: expect.any(String), items: [{ text: "next" }] });
    u.backend.sendMessage(running.id, "hello again");
    await waitFor(() => u.results(running.id).length === 2, "its next turn");
    await u.backend.shutdown();
  });
});

describe("answering for a private thread", () => {
  it("lists what's waiting, and what deleting each would lose", async () => {
    const t = await makeProject();
    const { backend, store, project } = t;
    const clean = await finished(t, { prompt: "hello", workspace: "worktree" });
    const dirty = await finished(t, { prompt: "hello", workspace: "worktree" });
    const general = await finished(t, { projectId: NO_PROJECT, prompt: "hello" });
    writeFileSync(join(dirty.worktreePath!, "notes.txt"), "unsaved");
    await backend.createThread({ projectId: project.id, prompt: "hello", workspace: "local", fromUser: true });
    const { threads, unread, copies } = await backend.listPrivateThreads();
    expect(threads).toHaveLength(3);
    const of = (id: string) => threads.find(x => x.id === id);
    expect(of(clean.id)).toEqual({ id: clean.id, title: clean.title, leftover: null, updatedAt: expect.any(Number), project: project.name, worktree: { path: clean.worktreePath, atRisk: null } });
    expect(of(dirty.id)?.worktree).toEqual({ path: dirty.worktreePath, atRisk: expect.stringContaining("uncommitted changes") });
    expect(of(general.id)).toMatchObject({ project: null, worktree: null });
    expect([unread, copies]).toEqual([0, []]);
    // Conversations the former window left that couldn't be read in are counted, not lost.
    legacyPrivateAssistant(store, "Coach");
    expect((await backend.listPrivateThreads()).unread).toBe(1);
    await backend.shutdown();
  });

  it("keeps one as an ordinary thread that's hidden from other computers, with everything it had", async () => {
    const t = await makeProject();
    const { backend, store } = t;
    const other = await backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", fromUser: true });
    await waitFor(() => t.results(other.id).length === 1, "turn");
    const kept = await finished(t, { prompt: "secretWord512", workspace: "worktree" });
    writeFileSync(join(kept.worktreePath!, "notes.txt"), "unsaved");
    store.setSetting(`privateAssistantMemory:${kept.id}`, { text: "Call me Sam." });
    store.appendEvent(kept.id, { kind: "user", text: "secondWord618", fromUser: true });
    store.appendEvent(kept.id, { kind: "reply", blocks: [{ type: "text", text: "replyWord926" }] });
    await waitFor(() => !!backend["changes"].all()[kept.id], "its changes to be counted");
    const seen = t.events.length;
    const { privacy: _, ...rest } = store.getThread(kept.id)!;
    // Newest of what search finds, for now. What was said in the kept thread came before it, whatever is kept when.
    store.appendEvent(other.id, { kind: "user", text: "sharedWord355", fromUser: true });
    store.appendEvent(kept.id, { kind: "user", text: "sharedWord355 again", fromUser: true });
    const before = JSON.stringify(store.listEvents(kept.id));
    const newest = () => store["db"].prepare("SELECT thread_id FROM message_text ORDER BY id DESC LIMIT 1").get();
    expect(newest()).toEqual({ thread_id: other.id });
    // A linked desktop looked while it was withheld.
    new PairedThreads(backend, store, true).directory();
    backend.keepPrivateThread(kept.id);
    expect(newest()).toEqual({ thread_id: other.id });
    expect(backend.searchThreads("sharedWord355").map(r => r.threadId).sort()).toEqual([kept.id, other.id].sort());
    const order = store["db"].prepare("SELECT seq FROM message_text WHERE thread_id = ? ORDER BY id").all(kept.id).map(r => Number(r.seq));
    expect(order.length).toBeGreaterThan(3);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(store.getThread(kept.id)).toEqual({ ...rest, hideFromComputers: true, position: expect.any(Number) });
    expect(backend.listThreads().map(x => x.id)).toEqual([kept.id, other.id]);
    expect(JSON.stringify(store.listEvents(kept.id))).toBe(before);
    expect(existsSync(join(kept.worktreePath!, "notes.txt"))).toBe(true);
    // A former private assistant's memory is still its own.
    expect(store.legacyPrivateMemory(kept.id)).toBe("Call me Sam.");
    // The window and phones hear of it, and it's found here like any other.
    expect(t.events.slice(seen)).toContainEqual({ type: "thread-updated", thread: expect.objectContaining({ id: kept.id }) });
    expect(t.events.slice(seen)).toContainEqual({ type: "changes-updated", threadId: kept.id, totals: backend.changeTotals()[kept.id] });
    expect(localEvent({ type: "thread-updated", thread: t.thread(kept.id)! }, store)).toBe(false);
    for (const word of ["secretWord512", "secondWord618", "replyWord926"]) expect(backend.searchThreads(word).map(r => r.threadId), word).toEqual([kept.id]);
    expect(JSON.stringify(await nimisMcp(backend, other.id).call("list_threads", {}))).toContain(kept.id);
    // Later messages are too.
    backend.sendMessage(kept.id, "laterWord734");
    await waitFor(() => t.results(kept.id).length === 2, "its next turn");
    expect(backend.searchThreads("laterWord734").map(r => r.threadId)).toEqual([kept.id]);
    // What each turn changes is recorded from here on.
    await backend.turnsRecorded();
    expect(backend.turnChanges(kept.id)).toMatchObject([{ prompt: "laterWord734", problem: null }]);
    // Linked desktops still know nothing of it.
    expect(backend.desktopView.hidden(kept.id)).toBe(true);
    for (const control of [true, false]) expect(JSON.stringify(new PairedThreads(backend, store, control).directory())).not.toContain(kept.id);
    expect((await backend.listPrivateThreads()).threads).toEqual([]);
    expect(() => backend.keepPrivateThread(kept.id)).toThrow(/isn't waiting/);
    expect(() => backend.keepPrivateThread(other.id)).toThrow(/isn't waiting/);
    expect(store.getThread(other.id)!.hideFromComputers).toBeNull();
    await backend.shutdown();
    // It's stored, not only remembered.
    const again = new Store(store.file);
    expect(again.isLocalOnly(kept.id)).toBe(false);
    expect(again.isHiddenFromComputers(kept.id)).toBe(true);
    again.deleteThread(kept.id);
    expect(again.legacyPrivateMemory(kept.id)).toBe("");
    again["db"].close();
  });

  it("never cleans one up by itself, and gives a settled one its full time again once it's kept", async () => {
    let now = Date.now();
    const t = await makeProject({ backend: { now: () => now } });
    const { backend, store } = t;
    const { id } = await finished(t, { prompt: "hello" });
    store.updateThread(id, { settledAt: 1 });
    await backend.updateSettings({ cleanUpAfterHours: 72 });
    await backend.sweepSettled();
    expect(store.hasThread(id)).toBe(true);
    backend.keepPrivateThread(id);
    await backend.sweepSettled();
    expect(store.getThread(id)).toMatchObject({ settledAt: now });
    now += 73 * 3_600_000;
    await backend.sweepSettled();
    expect(store.hasThread(id)).toBe(false);
    await backend.shutdown();
  });

  it("deletes one with its worktree, but never unsaved work", async () => {
    const t = await makeProject();
    const { backend, store, project, repo } = t;
    const clean = await finished(t, { prompt: "hello", workspace: "worktree" });
    const dirty = await finished(t, { prompt: "hello", workspace: "worktree" });
    const gone = await finished(t, { prompt: "hello", workspace: "worktree" });
    const seen = t.events.length;
    await backend.deleteThread(clean.id, true);
    expect([store.hasThread(clean.id), existsSync(clean.worktreePath!)]).toEqual([false, false]);
    const notes = join(dirty.worktreePath!, "notes.txt");
    writeFileSync(notes, "unsaved");
    // Written after the prompt listed it as clean.
    await expect(backend.deleteThread(dirty.id, true)).rejects.toThrow(/uncommitted changes/);
    expect((await backend.listPrivateThreads()).threads.map(x => x.id)).toContain(dirty.id);
    await backend.deleteThread(dirty.id, false);
    expect([store.hasThread(dirty.id), existsSync(notes)]).toEqual([false, true]);
    expect(sh(repo, "worktree", "list")).toContain(dirty.worktreePath);
    // And when its folder was removed outside Nimis.
    rmSync(gone.worktreePath!, { recursive: true, force: true });
    await backend.deleteThread(gone.id, true);
    expect(store.hasThread(gone.id)).toBe(false);
    // Nobody hears that it was there.
    expect(t.events.slice(seen).every(e => localEvent(e, store))).toBe(true);
    await backend.removeProject(project.id);
    await backend.shutdown();
  });

  it("can go without a worktree Git won't remove, and says where files are that one left", async () => {
    const t = await makeProject();
    const locked = await finished(t, { prompt: "hello", workspace: "worktree" });
    sh(t.repo, "worktree", "lock", locked.worktreePath!);
    await expect(t.backend.deleteThread(locked.id, true)).rejects.toThrow(/locked/);
    await t.backend.deleteThread(locked.id, false);
    expect([t.store.hasThread(locked.id), existsSync(locked.worktreePath!)]).toEqual([false, true]);
    const partly = await finished(t, { prompt: "hello" });
    const left = "The worktree was only partly removed: some files are left in /x.";
    t.store.updateThread(partly.id, { worktreePath: null, cleanupBlocked: left });
    expect((await t.backend.listPrivateThreads()).threads).toMatchObject([{ id: partly.id, leftover: left, worktree: null }]);
    await t.backend.shutdown();
  });

  it("names the database copies that hold private conversations, and only those", async () => {
    const dir = tempDir();
    const file = join(dir, "nimis.db");
    const seed = new Store(file);
    // One from before there were private threads, and one from when there were, without any.
    new Store(`${file}.before-migration-40`, MIGRATIONS.slice(0, MIGRATIONS.findIndex(m => m.includes("ADD COLUMN privacy"))))["db"].close();
    seed["db"].prepare("VACUUM INTO ?").run(`${file}.before-migration-50`);
    legacyPrivateChat(seed, "Trip ideas", [["Where in May?", "Lisbon."]]);
    seed["db"].close();
    writeFileSync(`${file}.before-migration-51`, "not a database");
    const t = await makeBackend(dir);
    const files = readdirSync(dir).sort();
    // The one it can't read may hold some.
    expect((await t.backend.listPrivateThreads()).copies).toEqual([`${file}.before-migration-51`, `${file}.before-private-fold`]);
    expect(readdirSync(dir).sort()).toEqual(files);
    // Deleting the thread leaves the copy, which the prompt says.
    await t.backend.deleteThread((await t.backend.listPrivateThreads()).threads[0].id, false);
    expect((await t.backend.listPrivateThreads())).toEqual({ threads: [], unread: 0, copies: [`${file}.before-migration-51`, `${file}.before-private-fold`] });
    await t.backend.shutdown();
  });
});

describe("what an Incognito conversation left", () => {
  const name = `incognito-${crypto.randomUUID()}`;
  const swept = (...uncleared: string[]) => ({ sweep: async () => ({ crashed: false, stopped: new Set<string>(), uncleared: new Set(uncleared) }) });

  it("is deleted at the next start, and nothing else is", async () => {
    const dir = tempDir();
    const outside = tempDir();
    writeFileSync(join(outside, "file"), "");
    for (const path of [name, "incognito-notes", "images", `${name}.txt`]) mkdirSync(join(dir, path));
    writeFileSync(join(dir, name, "transcript"), "secret");
    const link = `incognito-${crypto.randomUUID()}`;
    symlinkSync(outside, join(dir, link), "dir");
    const t = await makeBackend(dir, { backend: { dataDir: dir } });
    await waitFor(() => !existsSync(join(dir, name)), "the leftover to go");
    await waitFor(() => !readdirSync(dir).includes(link), "the link to go");
    expect(readdirSync(dir)).toEqual(expect.arrayContaining(["incognito-notes", "images", `${name}.txt`]));
    expect(existsSync(join(outside, "file"))).toBe(true);
    await t.backend.shutdown();
  });

  it("stays while a process it started may still write there", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, name));
    await removeIncognitoLeftovers(dir, swept(name));
    expect(existsSync(join(dir, name))).toBe(true);
    await expect(removeIncognitoLeftovers(dir, { sweep: () => Promise.reject(new Error("no process table")) })).rejects.toThrow();
    expect(existsSync(join(dir, name))).toBe(true);
    await removeIncognitoLeftovers(dir, swept("some-thread"));
    expect(existsSync(join(dir, name))).toBe(false);
  });
});
