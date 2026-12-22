import type { Titler } from "./titler";
import { existsSync, rmSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { localEvent } from "@shared/privacy";
import { githubLink } from "@shared/links";
import { NO_PROJECT, type Thread } from "@shared/types";
import { makeProject, waitFor } from "../test/helpers";
import { nimisMcp } from "./mcp";
import { THREAD_UNAVAILABLE } from "./mcpInspection";
import { PairedThreads } from "./pairedThreads";

describe("private threads", () => {
  it("run like ordinary threads in a project worktree, shown only in this Mac's window", async () => {
    const t = await makeProject();
    const { backend, store, project } = t;
    const thread = await backend.createThread({ projectId: project.id, prompt: "fix the bug", workspace: "worktree", privacy: "private", fromUser: true });
    expect(thread).toMatchObject({ privacy: "private", projectId: project.id, workspace: "worktree" });
    await waitFor(() => t.results(thread.id).length === 1, "first turn");
    const current = store.getThread(thread.id)!;
    expect(current.worktreePath && existsSync(current.worktreePath)).toBeTruthy();
    expect(t.runnerThreads.map(r => r.id)).toContain(thread.id);
    backend.sendMessage(thread.id, "and the test");
    await waitFor(() => t.results(thread.id).length === 2, "second turn");
    expect(backend.listThreads(undefined, true).map(x => x.id)).toContain(thread.id);
    expect(backend.listThreads().map(x => x.id)).not.toContain(thread.id);
    expect(backend.getLocalThread(thread.id)?.id).toBe(thread.id);
    expect(backend.getThread(thread.id)).toBeUndefined();
    // Its events reach the window (the service keeps them from paired devices and notifications).
    expect(t.events.some(e => e.type === "thread-updated" && e.thread.id === thread.id)).toBe(true);
    expect(t.events.filter(e => "threadId" in e && e.threadId === thread.id).every(e => localEvent(e, store))).toBe(true);
    expect(store.search("fix the bug")).toEqual([]);
    expect(store.listTurnUsage(0).map(r => r.threadId)).not.toContain(thread.id);
    await backend.shutdown();
  });

  it("keep their tools and other threads' tools away from each other", async () => {
    const t = await makeProject();
    const { backend, project } = t;
    const ordinary = await backend.createThread({ projectId: project.id, prompt: "hello", workspace: "local", fromUser: true });
    const hidden = await backend.createThread({ projectId: NO_PROJECT, prompt: "secretWord512", workspace: "local", privacy: "private", fromUser: true });
    await waitFor(() => t.results(ordinary.id).length === 1 && t.results(hidden.id).length === 1, "both turns");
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
    for (const name of ["get_thread", "get_events", "send_message", "watch_thread", "rename_thread", "settle_thread", "answer_approval", "answer_question", "interrupt_thread"] as const) {
      const args = name === "send_message" ? { text: "x" } : name === "watch_thread" ? { events: ["finished"] }
        : { text: "x", title: "x", events: ["finished"], approvalId: "a", allow: true, answers: {} };
      expect(await other.call(name, { threadId: hidden.id, ...args }))
        .toMatchObject({ isError: true, content: [{ text: name === "get_events" ? THREAD_UNAVAILABLE : "Thread unavailable." }] });
    }
    await backend.shutdown();
  });

  it("start only from the user, with no parent, fork, links or schedule", async () => {
    const t = await makeProject();
    const { backend, project } = t;
    const parent = await backend.createThread({ projectId: project.id, prompt: "hello", workspace: "local", fromUser: true });
    await waitFor(() => t.results(parent.id).length === 1, "parent turn");
    const input = { projectId: project.id, prompt: "x", workspace: "local", privacy: "private" } as const;
    const before = backend.listThreads(undefined, true).length;
    await expect(backend.createThread(input)).rejects.toThrow(/unavailable/);
    await expect(backend.createThread({ ...input, fromUser: true }, parent.id)).rejects.toThrow(/unavailable/);
    await expect(backend.createThread({ ...input, fromUser: true, links: [{ target: "#1" }] })).rejects.toThrow(/unavailable/);
    await expect(backend.createThread({ ...input, fromUser: true }, undefined, [], () => {})).rejects.toThrow(/unavailable/);
    await expect(backend.createThread({ ...input, fromUser: true, fork: { threadId: parent.id, seq: 1 } })).rejects.toThrow(/unavailable/);
    await expect(backend.createThread({ ...input, fromUser: true, privacy: "incognito" as "private" })).rejects.toThrow(/unavailable/);
    expect(backend.listThreads(undefined, true)).toHaveLength(before);
    await backend.shutdown();
  });

  it("keep their project from being removed and stay out of automatic cleanup", async () => {
    const t = await makeProject();
    const { backend, store, project } = t;
    const thread: Thread = await backend.createThread({ projectId: project.id, prompt: "hi", workspace: "local", privacy: "private", fromUser: true });
    await waitFor(() => t.results(thread.id).length === 1, "turn");
    await expect(backend.removeProject(project.id)).rejects.toThrow(/private threads/);
    // It works in the project's own folder, which stays free for other projects and worktrees.
    expect(store.protectedFolders()).not.toContain(project.path);
    store.updateThread(thread.id, { settledAt: 1 });
    await backend.updateSettings({ cleanUpSettled: true });
    await backend.sweepSettled();
    expect(store.getThread(thread.id)).toBeDefined();
    await backend.deleteThread(thread.id, true);
    expect(store.getThread(thread.id)).toBeUndefined();
    await backend.removeProject(project.id);
    await backend.shutdown();
  });

  it("have no links, aren't named in bulk, and move only when the window lists them", async () => {
    const t = await makeProject();
    const { backend, store, project } = t;
    const pr = "https://github.com/acme/widgets/pull/7";
    const ordinary = await backend.createThread({ projectId: project.id, prompt: "review", workspace: "local", fromUser: true });
    const hidden = await backend.createThread({ projectId: project.id, prompt: "review", workspace: "local", privacy: "private", fromUser: true });
    const second = await backend.createThread({ projectId: project.id, prompt: "hi", workspace: "local", privacy: "private", fromUser: true });
    await waitFor(() => [ordinary, hidden, second].every(x => t.results(x.id).length === 1), "turns");
    const links = (id: string) => store["db"].prepare("SELECT COUNT(*) AS n FROM thread_links WHERE thread_id = ?").get(id)?.n;
    // As if each thread's prompt, branch or tool call named the PR.
    const found = { ...githubLink("acme/widgets", "github-pr", 7), role: "reviewing" as const };
    const internals = backend as unknown as {
      detectLinks(id: string, detect: () => { links: typeof found[]; jiraSite: null }): void;
      saveLinks(id: string, links: typeof found[], source: string): unknown[];
    };
    for (const x of [ordinary, hidden]) internals.detectLinks(x.id, () => ({ links: [found], jiraSite: null }));
    await waitFor(() => links(ordinary.id) === 1, "the ordinary thread's link");
    expect(links(hidden.id)).toBe(0);
    expect(internals.saveLinks(hidden.id, [found], "agent")).toEqual([]);
    // Nor does one teach Nimis its Jira site.
    internals.detectLinks(hidden.id, () => ({ links: [], jiraSite: "acme.atlassian.net" } as never));
    expect(JSON.stringify(backend.getSettings())).not.toContain("acme.atlassian.net");
    await expect(backend.addLink(hidden.id, pr)).rejects.toThrow(/Private threads can't have links/);
    expect(links(hidden.id)).toBe(0);

    await waitFor(() => backend.titlingThreads(true).length === 0, "first titles");
    for (const x of [ordinary, hidden]) store.updateThread(x.id, { titleSource: "auto" });
    const retitle = vi.spyOn(backend as unknown as { retitle: (id: string) => Promise<boolean> }, "retitle");
    await backend.regenerateOpenTitles();
    expect(retitle.mock.calls.map(([id]) => id)).toContain(ordinary.id);
    expect(retitle.mock.calls.map(([id]) => id)).not.toContain(hidden.id);

    const order = () => backend.listThreads(project.id, true).map(x => x.id);
    // The newest thread goes on top, private or not.
    expect(order()).toEqual([second.id, hidden.id, ordinary.id]);
    let seen = t.events.length;
    // The window hears where the private threads went.
    const heard = () => {
      const moved = t.events.slice(seen).flatMap(e => e.type === "thread-updated" ? [[e.thread.id, e.thread.position]] : []);
      for (const id of [second.id, hidden.id]) expect(moved).toContainEqual([id, store.getThread(id)!.position]);
      seen = t.events.length;
    };
    const later = await backend.createThread({ projectId: project.id, prompt: "hi", workspace: "local", fromUser: true });
    expect(order()).toEqual([later.id, second.id, hidden.id, ordinary.id]);
    heard();
    // As when an ordinary thread is taken back from settled (or woken from snooze).
    await backend.settleThread(ordinary.id);
    backend.unsettleThread(ordinary.id);
    expect(order()).toEqual([ordinary.id, later.id, second.id, hidden.id]);
    heard();
    backend.reorderThreads(project.id, [second.id, ordinary.id, hidden.id, later.id]);
    expect(order()).toEqual([second.id, ordinary.id, hidden.id, later.id]);
    // Ordinary positions stay whole and gapless, so shared lists reveal nothing about private ones.
    expect(backend.listThreads(project.id).map(x => x.position)).toEqual([1, 2]);
    // A list without them (all a paired device can send) keeps each just above the same ordinary thread.
    backend.reorderThreads(project.id, [later.id, ordinary.id]);
    expect(order()).toEqual([hidden.id, later.id, second.id, ordinary.id]);
    expect(backend.listThreads(project.id).map(x => x.position)).toEqual([1, 2]);
    expect(() => backend.getStorage({ threadId: hidden.id })).toThrow("Unknown thread.");
    await backend.shutdown();
  });

  it("delete with their worktree, and keep their approvals out of the backend's shared lists", async () => {
    const t = await makeProject();
    const { backend, store, project } = t;
    const thread = await backend.createThread({ projectId: project.id, prompt: "question", workspace: "worktree", privacy: "private", fromUser: true });
    await waitFor(() => backend.pendingApprovals(true).some(a => a.threadId === thread.id), "the private question");
    // Paired Macs and other shared callers use the defaults.
    expect(backend.pendingApprovals().map(a => a.threadId)).not.toContain(thread.id);
    // A linked Mac's view of this Mac, with control or without.
    for (const control of [true, false]) expect(JSON.stringify(new PairedThreads(backend, store, control).directory())).not.toContain(thread.id);
    await backend.interruptThread(thread.id);
    await waitFor(() => t.statusOf(thread.id) !== "running" && t.statusOf(thread.id) !== "awaiting-approval", "the interrupt");
    const worktree = store.getThread(thread.id)!.worktreePath!;
    expect(existsSync(worktree)).toBe(true);
    await backend.deleteThread(thread.id, true);
    expect(store.getThread(thread.id)).toBeUndefined();
    expect(existsSync(worktree)).toBe(false);
    // And when its folder was removed outside Nimis.
    const gone = await backend.createThread({ projectId: project.id, prompt: "hi", workspace: "worktree", privacy: "private", fromUser: true });
    await waitFor(() => t.results(gone.id).length === 1, "turn");
    rmSync(store.getThread(gone.id)!.worktreePath!, { recursive: true, force: true });
    await backend.deleteThread(gone.id, true);
    expect(store.getThread(gone.id)).toBeUndefined();
    await backend.shutdown();
  });

  it("keep their tasks, names being written and changes out of the backend's shared lists and linked Macs' view", async () => {
    // Background tasks keep running, and names keep being written, until the test ends.
    const titler = { generate: (_context: unknown, signal: AbortSignal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("Stopped.")))) } as unknown as Titler;
    const t = await makeProject({ titler, fake: { backgroundRuns: () => new Promise(() => {}) } });
    const { backend, store, project } = t;
    const tasks = await backend.createThread({ projectId: project.id, prompt: "background", workspace: "local", permissionMode: "bypassPermissions", privacy: "private", fromUser: true });
    const files = await backend.createThread({ projectId: project.id, prompt: "localfiles", workspace: "worktree", permissionMode: "bypassPermissions", privacy: "private", fromUser: true });
    await waitFor(() => files.id in backend.changeTotals(true), "the private changes");
    await waitFor(() => tasks.id in backend.liveTasks(true), "the private task");
    await waitFor(() => backend.titlingThreads(true).includes(tasks.id), "the private thread's name");
    expect(Object.keys(backend.liveTasks())).not.toContain(tasks.id);
    expect(backend.titlingThreads()).not.toContain(tasks.id);
    expect(Object.keys(backend.changeTotals())).not.toContain(files.id);
    for (const control of [true, false]) {
      const view = JSON.stringify(new PairedThreads(backend, store, control).directory());
      for (const id of [tasks.id, files.id]) expect(view).not.toContain(id);
    }
    await backend.shutdown();
  });

  it("wake from snooze on their own", async () => {
    const t = await makeProject();
    const { backend, project } = t;
    const hidden = await backend.createThread({ projectId: project.id, prompt: "hi", workspace: "local", privacy: "private", fromUser: true });
    await waitFor(() => t.results(hidden.id).length === 1, "turn");
    backend.snoozeThread(hidden.id, 0.001);
    expect(t.store.snoozedThreads().map(x => x.id)).toContain(hidden.id);
    await waitFor(() => t.thread(hidden.id)?.snoozedUntil === null, "the snooze to end");
    await backend.shutdown();
  });

  it("send nothing to the phone and stay out of other threads' recaps", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
    const t = await makeProject({ backend: { fetch } });
    const { backend, project } = t;
    await backend.updateSettings({ attentionMode: "focus", ntfyTopic: "test" });
    const ordinary = await backend.createThread({ projectId: project.id, prompt: "hello", workspace: "local", fromUser: true });
    const hidden = await backend.createThread({ projectId: project.id, prompt: "secretWord777", workspace: "local", privacy: "private", fromUser: true });
    await waitFor(() => t.results(ordinary.id).length === 1 && t.results(hidden.id).length === 1, "both turns");
    await backend.notifyUser(ordinary.id, { message: "visibleNote" }, true);
    await backend.notifyUser(hidden.id, { message: "secretNote" }, true).catch(() => {});
    await backend.updateSettings({ attentionMode: "normal" });
    expect(JSON.stringify(fetch.mock.calls)).toContain("visibleNote");
    const shared = JSON.stringify([fetch.mock.calls, t.events.filter(e => e.type === "thread-attention" && e.threadId !== hidden.id)]);
    for (const value of [hidden.id, "secretWord777", "secretNote", t.thread(hidden.id)!.title]) expect(shared).not.toContain(value);
    await backend.shutdown();
  });
});
