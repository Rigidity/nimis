import { describe, expect, it } from "vitest";
import type { BackendEvent } from "@shared/types";
import { buildItems } from "../renderer/src/timelineItems";
import { contextSize } from "../renderer/src/compaction";
import { makeProject, waitFor } from "../test/helpers";

async function idleThread() {
  const t = await makeProject();
  const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
  await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
  const compacting = () => t.events.flatMap((e: BackendEvent) => (e.type === "thread-compacting" && e.threadId === thread.id ? [e.compacting] : []));
  return { ...t, id: thread.id, compacting };
}

describe("compaction", () => {
  it("queues a composer command behind a busy turn", async () => {
    const t = await idleThread();
    t.backend.sendUserMessage(t.id, "slow");
    t.backend.sendUserMessage(t.id, "/compact");
    expect(t.backend.getQueue(t.id).items.map(item => item.text)).toEqual(["/compact"]);
    await waitFor(() => t.compacting().length === 2, "queued compaction");
  });

  it("shows a thread compacting while it does, and where it compacted once done", async () => {
    const t = await idleThread();
    expect(contextSize(t.backend.getEvents(t.id)).tokens).toBeGreaterThan(0);
    t.backend.sendMessage(t.id, "/compact");
    await waitFor(() => t.backend.compactingThreads().includes(t.id), "the compaction to start");
    await waitFor(() => t.statusOf(t.id) === "idle", "the compaction to finish");
    expect(t.backend.compactingThreads()).toEqual([]);
    expect(t.compacting()).toEqual([true, false]);
    const events = t.backend.getEvents(t.id);
    // The summary and the command's output, which the session sends as user messages, aren't shown as the user's.
    expect(buildItems(events).filter((i) => i.kind === "user").map((i) => (i.kind === "user" ? i.text : ""))).toEqual(["hello", "/compact"]);
    expect(buildItems(events).find((i) => i.kind === "compacted")).toMatchObject({ kind: "compacted", auto: false, preTokens: expect.any(Number), postTokens: expect.any(Number) });
    // The context is the summary now, so the thread no longer looks worth compacting.
    const boundary = buildItems(events).find((i) => i.kind === "compacted");
    expect(contextSize(events).tokens).toBe(boundary?.kind === "compacted" ? boundary.postTokens : null);
  });

  it("shows a compaction the session did by itself partway through a turn", async () => {
    const t = await idleThread();
    t.backend.sendMessage(t.id, "autocompact");
    await waitFor(() => t.compacting().length === 2, "the compaction");
    // It stops showing as soon as the compaction is done, while the turn carries on.
    expect(t.statusOf(t.id)).toBe("running");
    expect(t.backend.compactingThreads()).toEqual([]);
    await waitFor(() => t.statusOf(t.id) === "idle", "the turn");
    const items = buildItems(t.backend.getEvents(t.id));
    const at = items.findIndex((i) => i.kind === "compacted");
    expect(items[at]).toMatchObject({ auto: true, preTokens: 160_000 });
    // The turn carried on after it.
    expect(items.slice(at).some((i) => i.kind === "assistant-text")).toBe(true);
  });

  it("stops showing it when the turn is stopped partway through", async () => {
    const t = await idleThread();
    t.backend.sendMessage(t.id, "/compact");
    await waitFor(() => t.backend.compactingThreads().includes(t.id), "the compaction to start");
    await t.backend.interruptThread(t.id);
    await waitFor(() => t.statusOf(t.id) === "idle", "the turn to stop");
    expect(t.backend.compactingThreads()).toEqual([]);
    expect(t.compacting()).toEqual([true, false]);
    expect(buildItems(t.backend.getEvents(t.id)).some((i) => i.kind === "compacted")).toBe(false);
  });

  it("stops showing it when the session ends partway through", async () => {
    const t = await idleThread();
    t.backend.sendMessage(t.id, "/compact");
    await waitFor(() => t.backend.compactingThreads().includes(t.id), "the compaction to start");
    await t.backend.settleThread(t.id);
    expect(t.backend.compactingThreads()).toEqual([]);
  });
});
