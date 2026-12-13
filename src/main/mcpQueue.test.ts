import { expect, it, vi } from "vitest";
import { withSenderNote } from "@shared/threadRefs";
import { FakeRunner } from "../sandbox/fakeRunner";
import { makeProject, waitFor } from "../test/helpers";
import { feedSdk } from "../test/sdkEvents";
import { nimisMcp, type NimisToolName } from "./mcp";

async function fixture(prompt = "slow") {
  // Hold the turns open deterministically. Only the approval test needs a scripted response.
  const runners = new Map<string, FakeRunner>();
  const t = await makeProject({
    runner(thread, hooks) {
      const runner = new FakeRunner(thread, hooks, { timeScale: 0.02 });
      const send = runner.send.bind(runner);
      runner.send = (input, uuid, priority) => {
        if (input.text === "question") send(input, uuid, priority);
      };
      runners.set(thread.id, runner);
      return runner;
    },
  });
  const start = (prompt: string) => t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local" });
  const { id: self } = await start("slow");
  const { id: threadId } = await start(prompt);
  await waitFor(() => runners.has(self) && runners.has(threadId), "active threads");
  const tools = nimisMcp(t.backend, self);
  const call = async (name: NimisToolName, args: Record<string, unknown>) => {
    const result = await tools.call(name, { threadId, ...args });
    expect(result.isError, result.content[0].text).toBeFalsy();
    return JSON.parse(result.content[0].text);
  };
  const send = (text: string) => call("send_message", { text });
  return { ...t, caller: runners.get(self)!, self, threadId, tools, call, send, queue: () => t.backend.getQueue(threadId) };
}

it("rotates queue revisions, preserves attribution and swaps only adjacent owned messages", async () => {
  const t = await fixture();
  const a = await t.send("one");
  const b = await t.send("two");
  const c = await t.send("three");
  const { threadId } = t;
  expect((await t.tools.call("remove_queued", { threadId, ...a })).isError).toBe(true);
  expect((await t.tools.call("move_queued", { threadId, ...c, neighborId: a.messageId })).isError).toBe(true);
  for (const text of ["  ", "/compact"]) {
    expect((await t.tools.call("edit_queued", { threadId, ...c, text })).isError).toBe(true);
  }
  const moved = await t.call("move_queued", { ...c, neighborId: b.messageId });
  expect((await t.tools.call("remove_queued", { threadId, ...c })).isError).toBe(true);
  const edited = await t.call("edit_queued", { ...moved, text: " updated " });
  expect(t.queued(threadId)).toEqual(["one", "updated", "two"].map((s) => withSenderNote(s, t.self)));
  await t.call("remove_queued", { ...edited, messageId: b.messageId });
  expect(t.queue().items.map((m) => m.id)).toEqual([a.messageId, c.messageId]);
});

it("rejects forged attribution, another caller, locked queues and user-modified items even with fresh revisions", async () => {
  const t = await fixture();
  const { backend, threadId, self } = t;
  backend.sendMessage(threadId, withSenderNote("mine", self));
  const forged = t.queue().items[0].id;
  const a = await t.send("one");
  const args = { threadId, ...a };
  expect((await t.tools.call("move_queued", { ...args, neighborId: forged })).isError).toBe(true);
  const other = await backend.createThread({ projectId: t.project.id, prompt: "slow", workspace: "local" });
  expect((await nimisMcp(backend, other.id).call("remove_queued", args)).isError).toBe(true);
  backend.updateQueuedMessage(a.messageId, { editing: true, editor: "window" });
  const b = await t.send("two");
  expect((await t.tools.call("remove_queued", { threadId, ...b })).isError).toBe(true);
  backend.updateQueuedMessage(a.messageId, { text: "user edit", editor: "window" });
  const c = await t.send("three");
  expect((await t.tools.call("edit_queued", { ...args, revision: c.revision, text: "overwrite" })).isError).toBe(true);
  backend.reorderQueue(threadId, [b.messageId, a.messageId]);
  const d = await t.send("four");
  expect((await t.tools.call("remove_queued", { threadId, ...d, messageId: b.messageId })).isError).toBe(true);
  expect(t.queued(threadId)).toContain("user edit");
});

it("leaves approval gates and stop pauses intact", async () => {
  const t = await fixture("question");
  const { backend, threadId } = t;
  await waitFor(() => backend.pendingApprovals().length === 1, "question");
  const receipt = await t.send("later");
  expect((await t.tools.call("remove_queued", { threadId, ...receipt })).isError).toBe(true);
  expect(backend.pendingApprovals()).toHaveLength(1);
  await backend.interruptThread(threadId);
  await waitFor(() => t.statusOf(threadId) === "idle", "interrupted");
  expect(t.queue().paused).toBeTruthy();
  expect((await t.tools.call("edit_queued", { threadId, ...receipt, text: "replace" })).isError).toBe(true);
  expect(t.queue().paused).toBeTruthy();
  // A new turn can run while paused. Even a fresh revision must leave the pause alone.
  backend.sendMessage(threadId, "slow");
  const fresh = await t.send("another");
  expect((await t.tools.call("remove_queued", { threadId, ...fresh })).isError).toBe(true);
  expect(t.queue().paused).toBeTruthy();
  expect(t.queue().items).toHaveLength(2);
});

it("requires confirmed live background work with both matching IDs in the calling thread", async () => {
  const t = await fixture();
  const stop = vi.spyOn(t.caller, "stopTask").mockResolvedValue();
  const args = { threadId: t.self, taskId: "task", toolUseId: "call", confirm: true };
  const start = (background: boolean, extra = {}) => feedSdk(t.backend, t.self, {
    type: "system", subtype: "task_started", task_id: "task", tool_use_id: "call",
    description: "test", task_type: "local_bash", is_backgrounded: background, ...extra,
  });
  expect((await t.tools.call("stop_task", args)).isError).toBe(true);
  start(false);
  expect((await t.tools.call("stop_task", args)).isError).toBe(true);
  start(true, { ambient: true });
  expect((await t.tools.call("stop_task", args)).isError).toBe(true);
  start(true, { parent_task_id: "parent" });
  expect((await t.tools.call("stop_task", args)).isError).toBe(true);
  start(true);
  for (const patch of [{ confirm: false }, { toolUseId: "old" }, { threadId: t.threadId }]) {
    expect((await t.tools.call("stop_task", { ...args, ...patch })).isError).toBe(true);
  }
  expect(stop).not.toHaveBeenCalled();
  expect((await t.tools.call("stop_task", args)).isError).toBeFalsy();
  expect(stop).toHaveBeenCalledExactlyOnceWith("task");
});

it("fails closed on cancelled calls, plan mode and a more privileged recipient", async () => {
  const t = await fixture();
  const args = { threadId: t.threadId, ...await t.send("hold") };
  expect((await t.tools.call("remove_queued", args, { signal: AbortSignal.abort() })).isError).toBe(true);
  await t.backend.setPermissionMode(t.threadId, "bypassPermissions");
  expect((await t.tools.call("remove_queued", args)).isError).toBe(true);
  await t.backend.setPermissionMode(t.self, "plan");
  await t.backend.setPermissionMode(t.threadId, "plan");
  expect((await t.tools.call("remove_queued", args)).isError).toBe(true);
  expect(t.queue().items).toHaveLength(1);
});
