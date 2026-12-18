import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { localEvent } from "@shared/privacy";
import { NO_PROJECT, type Thread } from "@shared/types";
import { makeProject, waitFor } from "../test/helpers";
import { nimisMcp } from "./mcp";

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
    for (const [name, args] of [["current_thread", {}], ["list_threads", {}], ["get_thread", { threadId: ordinary.id }]] as const) {
      expect(await own.call(name, args)).toMatchObject({ isError: true, content: [{ text: "Thread unavailable." }] });
    }
    const other = nimisMcp(backend, ordinary.id);
    expect(JSON.stringify(await other.call("list_threads", {}))).not.toContain(hidden.id);
    for (const name of ["get_thread", "get_events", "send_message", "watch_thread", "rename_thread", "settle_thread"] as const) {
      expect(await other.call(name, { threadId: hidden.id, text: "x", title: "x", events: ["finished"] }))
        .toMatchObject({ isError: true, content: [{ text: "Thread unavailable." }] });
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
    store.updateThread(thread.id, { settledAt: 1 });
    await backend.updateSettings({ cleanUpSettled: true });
    await backend.sweepSettled();
    expect(store.getThread(thread.id)).toBeDefined();
    await backend.deleteThread(thread.id, true);
    expect(store.getThread(thread.id)).toBeUndefined();
    await backend.removeProject(project.id);
    await backend.shutdown();
  });
});
