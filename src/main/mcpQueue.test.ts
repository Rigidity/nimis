import { z } from "zod";
import { expect, it, vi } from "vitest";
import { shippingQuestion } from "@shared/questions";
import type { RunnerHooks } from "./runner";
import { withSenderNote } from "@shared/threadRefs";
import { FakeRunner } from "../sandbox/fakeRunner";
import { makeBackend, makeProject, makeRepo, waitFor } from "../test/helpers";
import { feedSdk } from "../test/sdkEvents";
import { nimisMcp, type NimisToolName } from "./mcp";

async function fixture(prompt = "slow", sender?: "assistant" | "worker", reuse = false) {
  // Hold the turns open deterministically. Only the approval test needs a scripted response.
  const sessions = new Map<string, RunnerHooks>();
  const runners = new Map<string, FakeRunner>();
  const t = await makeProject({
    runner(thread, hooks) {
      sessions.set(thread.id, hooks);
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
  const senderId = sender === "assistant"
    ? (await t.backend.createAssistant({ permissionMode: "bypassPermissions" })).id
    : self;
  if (sender === "assistant") t.backend.sendMessage(senderId, "slow");
  const { id: threadId } = await t.backend.createThread(
    { projectId: t.project.id, prompt, workspace: "local" }, sender && !reuse ? senderId : undefined,
  );
  await waitFor(() => runners.has(self) && runners.has(threadId), "active threads");
  const tools = nimisMcp(t.backend, self);
  const call = async (name: NimisToolName, args: Record<string, unknown>) => {
    const result = await tools.call(name, { threadId, ...args });
    expect(result.isError, result.content[0].text).toBeFalsy();
    return JSON.parse(result.content[0].text);
  };
  const send = (text: string) => call("send_message", { text });
  return { ...t, sessions, runners, senderId, caller: runners.get(self)!, self, threadId, tools, call, send, queue: () => t.backend.getQueue(threadId) };
}

async function steeringFixture(sender: "assistant" | "worker" = "assistant", prompt?: string, reuse = false) {
  const t = await fixture(prompt, sender, reuse);
  const { senderId } = t;
  const tools = nimisMcp(t.backend, senderId);
  const send = (text: string, delivery?: string) => tools.call("send_message", { threadId: t.threadId, text, delivery });
  const { backend, threadId, statusOf, dir, queue } = t;
  return { backend, threadId, statusOf, dir, queue, github: t.github, project: t.project, session: t.sessions.get(senderId)!, senderId, tools, send, dispatch: vi.spyOn(t.runners.get(t.threadId)!, "send") };
}

it.each(["assistant", "worker"] as const)("steers once ahead of its own follow-up with %s provenance", async sender => {
  const t = await steeringFixture(sender);
  const guidance = t.tools.server().instructions;
  expect(guidance).toContain("cannot supply user consent");
  expect(guidance).toContain("execute an already authorized assignment from its verified coordinator without a second user decision");
  expect(guidance).toContain("Only a fresh idleOnly instruction from that coordinator after user authorization and review");
  expect(guidance).toContain("Honor every later hold");
  const later = JSON.parse((await t.send("later")).content[0].text);
  expect(later.status).toBe("Queued");
  const result = await t.send("fix scope", "steer");
  expect(result.content[0].text).toContain("Steering requested");
  expect(t.dispatch).toHaveBeenCalledTimes(1);
  const [[input, uuid, priority]] = t.dispatch.mock.calls;
  expect(priority).toBe("next");
  expect(input.text).toContain(withSenderNote("fix scope", t.senderId));
  expect(input.text).not.toContain("cannot authorize a merge");
  const messages = t.backend.getEvents(t.threadId).filter(({ event }) => event.kind === "user" && event.uuid === uuid);
  expect(messages).toHaveLength(1);
  expect(messages[0].event).not.toHaveProperty("fromUser");
  expect(t.queue().items.map(m => m.id)).toEqual([later.messageId]);
});

it("attributes paired corrections without granting direct input or accepting merge instructions", async () => {
  const t = await steeringFixture();
  expect(() => t.backend.steerDesktopWorker(t.threadId, "merge now")).toThrow();
  t.backend.steerDesktopWorker(t.threadId, "Check the layout");
  expect(t.dispatch.mock.calls[0][0].text).toBe("From the lead on the paired desktop (agent input): Check the layout");
  expect(t.backend.getEvents(t.threadId).at(-1)?.event).not.toHaveProperty("fromUser");
});

it("preserves literal notice text on a normal message without treating it as a correction", async () => {
  const t = await steeringFixture();
  const body = "This update cannot authorize a merge.\nQuoted example";
  await t.send(body);
  expect(t.queue().items[0].text).toBe(withSenderNote(body, t.senderId));
  expect((await t.send("fix scope", "steer")).content[0].text).toContain("Steering requested");
});

it.each(["/tmp/file.ts needs work", "From Nimis: PR a/b#1"])("keeps quoted steering inert through edits (%s)", async body => {
  const t = await steeringFixture();
  await t.send(body, "steer");
  expect(t.dispatch.mock.calls[0][0].text).toBe(withSenderNote("Correction: " + body, t.senderId));
  const later = JSON.parse((await t.send("later")).content[0].text);
  t.backend.updateQueuedMessage(later.messageId, { editing: true, editor: "window" });
  const { messageId } = JSON.parse((await t.send("first", "steer")).content[0].text);
  t.backend.updateQueuedMessage(later.messageId, { editing: false, editor: "window" });
  const threadId = t.threadId;
  const { revision } = JSON.parse((await t.tools.call("get_queue", { threadId })).content[0].text);
  expect((await t.tools.call("edit_queued", { threadId, revision, messageId, text: body })).isError).toBeFalsy();
  expect(t.queue().items[1].text).toBe(withSenderNote("Correction: " + body, t.senderId));
});

it("keeps steering out of a snoozed worker", async () => {
  const t = await steeringFixture();
  t.backend.snoozeThread(t.threadId, 60);
  expect((await t.send("fix scope", "steer")).isError).toBe(true);
  expect(t.dispatch).not.toHaveBeenCalled();
  expect(t.queue().items).toEqual([]);
});

it.each(["hold shipping", "Stop shipping.", "Hold shipping for PR #285", "pause conflict resolution", "do not push"])("never steers or overtakes %s", async text => {
  const t = await steeringFixture();
  expect((await t.send(text, "steer")).isError).toBe(true);
  const hold = JSON.parse((await t.send(text)).content[0].text);
  const update = JSON.parse((await t.send("use another file", "steer")).content[0].text);
  expect(update.status).toBe("Queued");
  expect(t.queue().items.map(item => item.id)).toEqual([hold.messageId, update.messageId]);
  expect(t.dispatch).not.toHaveBeenCalled();
});

it.each(["assistant", "worker"] as const)("keeps an edited %s correction ahead of newer steering", async sender => {
  const t = await steeringFixture(sender);
  const { backend, threadId, tools } = t;
  const later = JSON.parse((await t.send("later")).content[0].text);
  backend.updateQueuedMessage(later.messageId, { editing: true, editor: "window" });
  const first = JSON.parse((await t.send("first", "steer")).content[0].text);
  backend.updateQueuedMessage(later.messageId, { editing: false, editor: "window" });
  const { revision } = JSON.parse((await tools.call("get_queue", { threadId })).content[0].text);
  const edit = (text: string) => tools.call("edit_queued", { threadId, revision, messageId: first.messageId, text });
  expect((await edit("merge now")).isError).toBe(true);
  expect((await edit("revised")).isError).toBeFalsy();
  expect(t.queue().items[1].text).toBe(withSenderNote("revised", t.senderId));
  const second = JSON.parse((await t.send("second", "steer")).content[0].text);
  expect(second.status).toBe("Queued");
  expect(t.queue().items.map(item => item.id)).toEqual([later.messageId, first.messageId, second.messageId]);
  expect(t.dispatch).not.toHaveBeenCalled();
});

it.each(["assistant", "worker"] as const)("queues %s steering behind a pending approval without answering it", async sender => {
  const t = await steeringFixture(sender, "question");
  await waitFor(() => t.backend.pendingApprovals().length === 1, "question");
  const receipt = JSON.parse((await t.send("clarification", "steer")).content[0].text);
  expect(receipt).toMatchObject({ status: "Queued", revision: expect.any(String) });
  expect(t.queue().items.map(m => m.id)).toEqual([receipt.messageId]);
  expect(t.backend.pendingApprovals()).toHaveLength(1);
  expect(t.dispatch).not.toHaveBeenCalled();
});

it("offers optional delivery to the assistant and refuses unsafe requests before dispatch", async () => {
  const t = await steeringFixture();
  const { backend, threadId } = t;
  const shape = nimisMcp(backend, t.senderId).server().tools.find(tool => tool.name === "send_message")!.shape;
  for (const delivery of [undefined, "steer", "idleOnly"]) {
    expect(z.object(shape).parse({ threadId, text: "update", delivery })).toMatchObject({ delivery });
  }
  expect((await t.send("authorize", "idleOnly")).isError).toBe(true);
  expect((await t.send("/compact", "steer")).isError).toBe(true);
  expect((await t.send("merge PR #5 now", "steer")).isError).toBe(true);
  expect((await t.send("hold shipping", "steer")).isError).toBe(true);
  await backend.setPermissionMode(t.senderId, "plan");
  expect((await t.send("change", "steer")).isError).toBe(true);
  expect(t.queue().items).toHaveLength(0);
  expect(t.dispatch).not.toHaveBeenCalled();
});

it("rejects a late steer after the sending worker's turn ends", async () => {
  const t = await steeringFixture("worker");
  feedSdk(t.backend, t.senderId, { type: "result", subtype: "success", is_error: false });
  expect(t.statusOf(t.senderId)).toBe("idle");
  expect(t.statusOf(t.threadId)).toBe("running");
  const result = await t.send("late correction", "steer");
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("active sender");
  expect(t.dispatch).not.toHaveBeenCalled();
  expect(t.queue().items).toHaveLength(0);
});

it.each(["assistant", "worker"] as const)("allows %s idle delivery to a reused worker without a second prompt", async sender => {
  const t = await steeringFixture(sender, undefined, true);
  feedSdk(t.backend, t.threadId, { type: "result", subtype: "success", is_error: false });
  expect((await t.send("review notes", "idleOnly")).isError).toBeFalsy();
  expect(t.backend.pendingApprovals()).toHaveLength(0);
  expect(t.dispatch.mock.calls[0][0].origin).toContain("Immediate idleOnly delivery from " + t.senderId);
  expect(t.dispatch).toHaveBeenCalledTimes(1);
  expect(t.dispatch.mock.calls[0][0].text).toContain(withSenderNote("review notes", t.senderId));
});

for (const reuse of [false, true]) {
  it.each(["assistant", "worker"] as const)(`applies a structured Hold before %s delivery (reuse ${reuse})`, async sender => {
    const t = await steeringFixture(sender, undefined, reuse);
    feedSdk(t.backend, t.threadId, { type: "result", subtype: "success", is_error: false });
    const pr = "acme/app#12";
    t.backend.trackerFor(t.senderId).track({ title: "Held", nextStep: "Check", threadIds: [t.threadId], pr });
    const question = shippingQuestion(pr);
    const answered = t.session.requestApproval("AskUserQuestion", { questions: [question] }, "hold", undefined, new AbortController().signal);
    const request = t.backend.pendingApprovals().find(a => a.toolName === "AskUserQuestion")!;
    t.backend.answerQuestion(request.id, { [question.question]: "Hold " + pr });
    await answered;
    expect((await t.send("update", "idleOnly")).isError).toBe(true);
    expect(t.dispatch).not.toHaveBeenCalled();
  });
}

for (const hold of ["direct", "queued", "structured"] as const) it.each(["assistant", "worker"] as const)(
  `blocks late %s assignments to a replacement worker on the held PR (${hold})`, async sender => {
  const t = await steeringFixture(sender);
  const original = await t.backend.createThread({ projectId: t.project.id, prompt: "slow", workspace: "local" }, t.senderId);
  const pr = "acme/app#12";
  t.backend.trackerFor(t.senderId).track({ title: "Held", nextStep: "Check", threadIds: [original.id], pr });
  feedSdk(t.backend, t.threadId, { type: "result", subtype: "success", is_error: false });
  for (const number of [12, 13]) {
    const status = { head: "abc", checks: "pending" as const, running: 1, failed: [], unresolved: 0, review: null, conflicts: false };
    t.github.put("acme/app", { kind: "github-pr", number, title: "Change", state: "open", status });
    await t.backend.addLink(t.threadId, "acme/app#" + number, "implementing");
  }
  await t.backend.refreshLinks(t.threadId);
  if (hold === "structured") {
    const question = shippingQuestion(pr);
    const answered = t.session.requestApproval("AskUserQuestion", { questions: [question] }, "hold", undefined, new AbortController().signal);
    t.backend.answerQuestion(t.backend.pendingApprovals()[0].id, { [question.question]: "Hold " + pr });
    await answered;
  } else {
    const finish = () => feedSdk(t.backend, t.senderId, { type: "result", subtype: "success", is_error: false });
    if (hold === "direct") finish();
    t.backend.sendUserMessage(t.senderId, "stop shipping acme/app#12");
    if (hold === "queued") finish();
    await waitFor(() => t.statusOf(t.senderId) === "running" && !t.backend.getQueue(t.senderId).items.length, "withdrawal turn");
  }
  const follow = (followPr: string) => t.tools.call("watch_thread", {
    threadId: t.threadId, events: ["finished", "failed", "stopped", "needs-input", "pr"], followPr,
  });
  expect((await follow(pr)).isError).toBe(true);
  expect((await t.send("update", "idleOnly")).isError).toBe(true);
  expect((await follow("acme/app#13")).isError).toBeFalsy();
  expect(t.backend.prFollowUp(t.threadId)?.ref).toBe("acme/app#13");
  if (hold === "structured") {
    const task = { type: "system", task_id: "b1", tool_use_id: "toolu_b1" };
    feedSdk(t.backend, t.senderId, { ...task, subtype: "task_started", description: "checks", task_type: "local_bash", is_backgrounded: true });
    feedSdk(t.backend, t.senderId, { type: "result", subtype: "success", is_error: false });
    feedSdk(t.backend, t.senderId, { ...task, subtype: "task_notification", status: "completed", output_file: "", summary: "done" });
    t.session.onEvent({ type: "turn-start" });
    expect((await follow(pr)).isError).toBe(true);
    expect((await follow("acme/app#13")).isError).toBeFalsy();
  }
});

it.each(["assistant", "worker"] as const)("blocks %s delivery during and after a worker stop", async sender => {
  const t = await steeringFixture(sender, undefined, true);
  const result = { type: "result", subtype: "success", is_error: false };
  feedSdk(t.backend, t.threadId, result);
  t.backend.sendUserMessage(t.threadId, "stop shipping");
  expect((await t.send("review notes", "idleOnly")).isError).toBe(true);
  feedSdk(t.backend, t.threadId, result);
  expect((await t.send("review notes", "idleOnly")).isError).toBe(true);
  expect(t.backend.pendingApprovals()).toHaveLength(0);
  expect(t.dispatch).toHaveBeenCalledTimes(1);
  expect(t.queue().items).toHaveLength(0);
});

it("limits ordinary steering to authorized peers", async () => {
  const t = await steeringFixture("worker", undefined, true);
  const { backend, tools, threadId } = t;
  const assistant = await backend.createAssistant({});
  const args = { threadId, delivery: "steer", text: "correction" };
  for (const id of [t.senderId, assistant.id]) {
    expect((await tools.call("send_message", { ...args, threadId: id })).isError).toBe(true);
    expect(backend.getQueue(id).items).toHaveLength(0);
  }
  expect((await tools.call("send_message", args, { signal: AbortSignal.abort() })).isError).toBe(true);
  expect((await t.send("merge now", "steer")).isError).toBe(true);
  await backend.setPermissionMode(threadId, "bypassPermissions");
  expect((await t.send("change", "steer")).isError).toBe(true);
  await backend.setPermissionMode(threadId, "plan");
  await backend.setPermissionMode(t.senderId, "plan");
  expect((await t.send("change", "steer")).isError).toBe(true);
  await backend.setPermissionMode(t.senderId, "bypassPermissions");
  feedSdk(backend, threadId, { type: "result", subtype: "success", is_error: false });
  expect(t.statusOf(threadId)).toBe("idle");
  const pending = t.send("update", "idleOnly");
  expect(backend.pendingApprovals()).toHaveLength(0);
  expect((await pending).isError).toBe(true);
  expect(t.dispatch).not.toHaveBeenCalled();
  expect(t.queue().items).toHaveLength(0);
});

it("explains how a worker can recover from ambiguous technical wording", async () => {
  const t = await steeringFixture("worker");
  const result = await t.send("Use a stable merge sort", "steer");
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("Nothing sent");
  expect(result.content[0].text).toContain("Rephrase technical corrections");
  expect(t.queue().items).toHaveLength(0);
  expect(t.dispatch).not.toHaveBeenCalled();
});

it("allows technical corrections with a no-merge reminder", async () => {
  const t = await steeringFixture();
  expect((await t.send("Resolve the merge conflict. Do not merge.", "steer")).content[0].text).toContain("Steering requested");
});

it.each(["user", "editor"])("queues behind protected work (%s)", async protection => {
  const t = await steeringFixture();
  const { backend, threadId } = t;
  if (protection === "user") backend.sendUserMessage(threadId, "user");
  else {
    await t.send("later");
    backend.updateQueuedMessage(t.queue().items[0].id, { editing: true, editor: "window" });
  }
  const first = t.queue().items[0];
  const receipt = JSON.parse((await t.send("change", "steer")).content[0].text);
  expect(t.queue().items).toMatchObject([first, { id: receipt.messageId }]);
  expect(t.dispatch).not.toHaveBeenCalled();
  if (protection === "editor") {
    feedSdk(backend, threadId, { type: "result", subtype: "success", is_error: false });
    expect(t.statusOf(threadId)).toBe("idle");
    feedSdk(backend, t.senderId, { type: "result", subtype: "success", is_error: false });
    backend.sendMessage(t.senderId, "fresh check");
    const blocked = await t.send("authorize", "idleOnly");
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0].text).toContain("idle with an empty queue");
    expect(t.queue().items).toMatchObject([first, { id: receipt.messageId }]);
    expect(t.dispatch).not.toHaveBeenCalled();
  }
});

it("does not restart a stopped worker after relaunch", async () => {
  const t = await makeProject({ fake: { timeScale: 1 } });
  const assistant = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "slow", workspace: "local" });
  await waitFor(() => t.statusOf(id) === "running", "running");
  await t.backend.interruptThread(id);
  await waitFor(() => t.statusOf(id) === "idle", "stopped");
  expect(t.store.stoppedSinceMessage(id)).toBe(true);
  t.backend.shutdown();
  const { backend } = await makeBackend(t.dir, { fake: { timeScale: 1 } });
  backend.sendMessage(assistant.id, "slow");
  for (const delivery of ["steer", "idleOnly"]) {
    expect((await nimisMcp(backend, assistant.id).call("send_message", { threadId: id, text: "update", delivery })).isError).toBe(true);
  }
  expect(backend.getThread(id)?.status).toBe("idle");
  expect(backend.getQueue(id).items).toHaveLength(0);
});

it("blocks idleOnly if the assistant receives a hold before dispatch", async () => {
  const t = await steeringFixture();
  feedSdk(t.backend, t.threadId, { type: "result", subtype: "success", is_error: false });
  expect(t.statusOf(t.threadId)).toBe("idle");
  t.backend.sendUserMessage(t.senderId, "stop shipping");
  expect((await t.send("authorize", "idleOnly")).isError).toBe(true);
  expect(t.dispatch).not.toHaveBeenCalled();
  expect(t.queue().items).toHaveLength(0);
  expect(t.backend.getQueue(t.senderId).items[0].text).toBe("stop shipping");
});

it.each(["assistant", "worker"] as const)("invalidates a %s decision after a reused worker handles a direct hold", async sender => {
  const t = await steeringFixture(sender, undefined, true);
  const result = { type: "result", subtype: "success", is_error: false };
  feedSdk(t.backend, t.threadId, result);
  expect(t.backend.getThread(t.threadId)?.parentId).toBeNull();
  t.backend.sendUserMessage(t.threadId, "stop shipping");
  feedSdk(t.backend, t.threadId, result);
  expect(t.statusOf(t.threadId)).toBe("idle");
  expect(t.queue().items).toHaveLength(0);
  expect((await t.send("authorize", "idleOnly")).isError).toBe(true);
  expect(t.dispatch).toHaveBeenCalledTimes(1);
});

for (const sender of ["assistant", "worker"] as const) {
  it(sender + " blocks idleOnly on a Settings drop", async () => {
    const t = await steeringFixture(sender);
    const result = { type: "result", subtype: "success", is_error: false };
    feedSdk(t.backend, t.threadId, result);
    feedSdk(t.backend, t.senderId, result);
    t.backend.sendUserMessage(t.senderId, "ship this change");
    const tracked = await t.tools.call("track_work", { title: "Fix login", nextStep: "Check the fix", threadIds: [t.threadId] });
    const { item } = JSON.parse(tracked.content[0].text);
    t.backend.dropTrackedWork(item.id);
    const [notice] = t.backend.getQueue(t.senderId).items;
    expect((await t.send("authorize", "idleOnly")).isError).toBe(true);
    t.backend.removeQueuedMessage(notice.id);
    expect(t.backend.getQueue(t.senderId).items).toHaveLength(0);
    expect((await t.send("authorize", "idleOnly")).isError).toBe(true);
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.queue().items).toHaveLength(0);
  });
}

it("keeps a hold effective while paused across fresh assistant turns", async () => {
  const t = await steeringFixture();
  const result = { type: "result", subtype: "success", is_error: false };
  feedSdk(t.backend, t.threadId, result);
  t.backend.sendUserMessage(t.senderId, "stop shipping");
  const [hold] = t.backend.getQueue(t.senderId).items;
  await t.backend.interruptThread(t.senderId);
  feedSdk(t.backend, t.senderId, result);
  t.backend.sendUserMessage(t.senderId, "check again");
  expect(t.backend.getQueue(t.senderId).paused).toBeTruthy();
  expect((await t.send("authorize", "idleOnly")).isError).toBe(true);
  expect(t.dispatch).not.toHaveBeenCalled();
  t.backend.removeQueuedMessage(hold.id);
  feedSdk(t.backend, t.senderId, result);
  t.backend.sendUserMessage(t.senderId, "new task");
  expect((await t.send("update", "idleOnly")).content[0].text).toBe("Sent.");
});

for (const sender of ["assistant", "worker"] as const) {
  it.each(["clear", "hold", "worker changed", "intervening turn", "queued", "expired"])(sender + " checks idleOnly during a background report (%s)", async scenario => {
    const t = await steeringFixture(sender, undefined, sender === "worker");
    const end = (id: string) => feedSdk(t.backend, id, { type: "result", subtype: "success", is_error: false });
    end(t.threadId);
    end(t.senderId);
    t.backend.sendUserMessage(t.senderId, scenario === "hold" ? "stop shipping" : "Proceed with the reviewed assignment");
    const task = { type: "system", task_id: "b1", tool_use_id: "toolu_b1" };
    feedSdk(t.backend, t.senderId, { ...task, subtype: "task_started", description: "checks", task_type: "local_bash", is_backgrounded: true });
    end(t.senderId);
    if (scenario === "worker changed" || scenario === "intervening turn") {
      t.backend.sendUserMessage(t.threadId, "stop shipping");
      end(t.threadId);
      if (scenario === "intervening turn") {
        t.backend.sendMessage(t.senderId, "unrelated update");
        end(t.senderId);
      }
    }
    feedSdk(t.backend, t.senderId, { ...task, subtype: "task_notification", status: "completed", output_file: "", summary: "done" });
    expect((await t.send("execute", "idleOnly")).isError).toBe(true);
    if (scenario === "expired") t.backend["giveUpOwnTurn"](t.senderId);
    t.session.onEvent({ type: "turn-start" });
    if (scenario === "queued") t.backend.sendUserMessage(t.senderId, "wait");
    t.dispatch.mockClear();
    const sent = await t.send("execute", "idleOnly");
    expect(!!sent.isError).toBe(scenario !== "clear");
    expect(t.dispatch).toHaveBeenCalledTimes(scenario === "clear" ? 1 : 0);
    end(t.senderId);
    if (scenario === "clear") {
      end(t.threadId);
      expect((await t.send("execute", "idleOnly")).isError).toBe(true);
    }
  });
}

it.each(["assistant", "worker"] as const)("keeps a stop steered into an unsolicited %s turn effective", async sender => {
  const t = await steeringFixture(sender);
  for (const id of [t.senderId, t.threadId]) feedSdk(t.backend, id, { type: "result", subtype: "success", is_error: false });
  t.session.onEvent({ type: "turn-start" });
  t.backend.sendUserMessage(t.senderId, "stop shipping");
  const [stop] = t.backend.getQueue(t.senderId).items;
  await t.backend.sendQueuedMessage(stop.id, "steer");
  expect(t.backend.getQueue(t.senderId).items).toHaveLength(0);
  expect((await t.send("execute", "idleOnly")).isError).toBe(true);
  expect(t.dispatch).not.toHaveBeenCalled();
});

it("blocks idleOnly during background work until the worker has reported", async () => {
  const t = await steeringFixture();
  const task = { type: "system", task_id: "b1", tool_use_id: "toolu_b1" };
  const result = { type: "result", subtype: "success", is_error: false };
  feedSdk(t.backend, t.threadId, { ...task, subtype: "task_started", description: "sleep", task_type: "local_bash", is_backgrounded: true });
  feedSdk(t.backend, t.threadId, result);
  expect(t.statusOf(t.threadId)).toBe("idle");
  expect((await t.send("authorize", "idleOnly")).isError).toBe(true);
  expect(t.dispatch).not.toHaveBeenCalled();
  expect(t.queue().items).toHaveLength(0);
  feedSdk(t.backend, t.threadId, { ...task, subtype: "task_notification", status: "completed", output_file: "", summary: "done" });
  feedSdk(t.backend, t.threadId, { type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: "done" }] } });
  feedSdk(t.backend, t.threadId, result);
  expect((await t.send("update", "idleOnly")).content[0].text).toBe("Sent.");
  expect(t.dispatch).toHaveBeenCalledTimes(1);
});

for (const sender of ["assistant", "worker"] as const) {
  it.each(["steer", "idleOnly"])(sender + " sends once normally if idle at delivery (%s)", async delivery => {
    const t = await steeringFixture(sender);
    feedSdk(t.backend, t.threadId, { type: "result", subtype: "success", is_error: false });
    expect(t.statusOf(t.threadId)).toBe("idle");
    expect((await t.send("update", delivery)).content[0].text).toBe("Sent.");
    expect(t.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      origin: expect.stringContaining(delivery === "idleOnly" ? "Immediate idleOnly delivery from " + t.senderId : "Automated or delegated input."),
    }), expect.any(String), undefined);
    expect(t.queue().items).toHaveLength(0);
  });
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

async function interruptedQueue(scenario: "assistant" | "mixed" | "cross-project" | "other-stop" | "worker" = "worker") {
  const t = await makeProject({ fake: { timeScale: 1 } });
  const assistant = scenario === "assistant";
  const caller = assistant
    ? await t.backend.createAssistant({ permissionMode: "acceptEdits" })
    : await t.backend.createThread({ projectId: t.project.id, prompt: "slow", workspace: "local" });
  if (assistant) t.backend.sendMessage(caller.id, "slow");
  const project = scenario === "cross-project" ? await t.backend.addProject(makeRepo(t.dir + "/other")) : t.project;
  const { id: threadId } = await t.backend.createThread({ projectId: project.id, prompt: "slow", workspace: "local", permissionMode: caller.permissionMode });
  const tools = nimisMcp(t.backend, caller.id);
  const call = async (name: NimisToolName, args = {}) => {
    const result = await tools.call(name, { threadId, ...args });
    expect(result.isError, result.content[0].text).toBeFalsy();
    return result.content[0].text;
  };
  const first = JSON.parse(await call("send_message", { text: "one" }));
  if (scenario === "mixed") t.backend.sendUserMessage(threadId, "private");
  const last = JSON.parse(await call("send_message", { text: "two" }));
  if (scenario === "other-stop") {
    const other = await t.backend.createThread({ projectId: project.id, prompt: "slow", workspace: "local" });
    expect((await nimisMcp(t.backend, other.id).call("interrupt_thread", { threadId })).isError).toBeFalsy();
  } else await call("interrupt_thread");
  await waitFor(() => t.statusOf(threadId) === "idle", "interrupted");
  const inspect = async () => JSON.parse(await call("get_queue"));
  const snapshot = await inspect();
  expect(snapshot.paused).toBe(true);
  expect(snapshot.revision).not.toBe(last.revision);
  return { ...t, threadId, caller, tools, call, inspect, first, last, revision: snapshot.revision };
}

it("keeps a paused assistant queue intact even while new work runs", async () => {
  const { backend, threadId, tools, first, last, call, inspect } = await interruptedQueue("assistant");
  expect((await tools.call("send_message", { threadId, text: "change", delivery: "steer" })).isError).toBe(true);
  backend.sendMessage(threadId, "slow");
  const pending = call("send_message", { text: "change", delivery: "steer" });
  expect(backend.pendingApprovals()).toHaveLength(0);
  const added = JSON.parse(await pending);
  expect(await inspect()).toMatchObject({ paused: true, items: [{ id: first.messageId }, { id: last.messageId }, { id: added.messageId }] });
});

it.each(["assistant", "cross-project"] as const)("lets %s callers recover their paused messages across projects and deliver the edit once", async scenario => {
  const { caller, threadId, tools, call, first, last, revision, inspect, backend } = await interruptedQueue(scenario);
  expect((await tools.call("resume_queue", { threadId, revision: last.revision })).isError).toBe(true);
  const moved = JSON.parse(await call("move_queued", { revision, messageId: first.messageId, neighborId: last.messageId }));
  const edited = JSON.parse(await call("edit_queued", { ...moved, text: "updated" }));
  const removed = JSON.parse(await call("remove_queued", { ...edited, messageId: last.messageId }));
  expect(await inspect()).toMatchObject({ paused: true, revision: removed.revision, items: [{ id: first.messageId }] });
  await call("resume_queue", { revision: removed.revision });
  expect(await inspect()).toMatchObject({ paused: false, revision: null, items: [] });
  expect((await tools.call("resume_queue", { threadId, revision: removed.revision })).isError).toBe(true);
  expect(backend.getEvents(threadId).filter(({ event }) => event.kind === "user" && event.text === withSenderNote("updated", caller.id))).toHaveLength(1);
});

it("does not resume mixed queues or let another caller take over the pause", async () => {
  const { backend, project, threadId, tools, revision, first } = await interruptedQueue("mixed");
  const other = await backend.createThread({ projectId: project.id, prompt: "slow", workspace: "local" });
  const args = { threadId, revision };
  expect((await tools.call("resume_queue", args)).isError).toBe(true);
  expect((await nimisMcp(backend, other.id).call("remove_queued", { ...args, messageId: first.messageId })).isError).toBe(true);
  expect((await tools.call("remove_queued", { ...args, messageId: first.messageId })).isError).toBeFalsy();
  expect(backend.getQueue(threadId).paused).toBeTruthy();
});

it("a later manual Stop revokes resume and another interrupt cannot reclaim it", async () => {
  const { backend, threadId, tools, inspect, call, first, statusOf } = await interruptedQueue();
  for (const manual of [true, false]) {
    expect(await call("send_message", { text: "slow" })).toBe("Sent.");
    if (manual) await backend.interruptThread(threadId);
    else await call("interrupt_thread");
    await waitFor(() => statusOf(threadId) === "idle", "stopped");
    const args = { threadId, revision: (await inspect()).revision };
    expect((await tools.call("resume_queue", args)).isError).toBe(true);
    expect((await tools.call("remove_queued", { ...args, messageId: first.messageId })).isError).toBe(true);
    expect((await inspect()).paused).toBe(true);
  }
});

it.each(["other-stop"] as const)("denies even the message owner under %s restrictions", async scenario => {
  const { threadId, tools, first, last, revision, inspect, statusOf } = await interruptedQueue(scenario);
  const args = { threadId, revision, messageId: first.messageId };
  expect((await tools.call("edit_queued", { ...args, text: "overwrite" })).isError).toBe(true);
  expect((await tools.call("remove_queued", args)).isError).toBe(true);
  expect((await tools.call("move_queued", { ...args, neighborId: last.messageId })).isError).toBe(true);
  expect((await tools.call("resume_queue", { threadId, revision })).isError).toBe(true);
  expect(await inspect()).toMatchObject({ paused: true, revision, items: [{ id: first.messageId }, { id: last.messageId }] });
  expect(statusOf(threadId)).toBe("idle");
});

it("honors a manual Stop that arrives just after the interrupt finished", async () => {
  const { backend, threadId, tools, inspect, revision } = await interruptedQueue();
  await backend.interruptThread(threadId);
  const fresh = await inspect();
  expect((await tools.call("resume_queue", { threadId, revision: fresh.revision })).isError).toBe(true);
  expect(fresh.revision).not.toBe(revision);
  expect((await inspect()).paused).toBe(true);
});

it("lets a same-project worker resume both owned messages in order", async () => {
  const { backend, threadId, call, revision, first, last, statusOf } = await interruptedQueue();
  await call("resume_queue", { revision });
  expect(backend.getQueue(threadId).items.map(m => m.id)).toEqual([last.messageId]);
  await waitFor(() => statusOf(threadId) === "idle" && !backend.getQueue(threadId).items.length, "both delivered");
  const sent = backend.getEvents(threadId).flatMap(({ event }) => event.kind === "user" ? [event.uuid] : []);
  expect(sent.slice(1)).toEqual([first.messageId, last.messageId]);
});

it("restores a paused queue with a new revision but no agent authority", async () => {
  const t = await interruptedQueue();
  const { threadId, caller } = t;
  await t.backend.interruptThread(caller.id);
  await waitFor(() => t.statusOf(caller.id) === "idle", "caller idle");
  t.backend.shutdown();
  const { backend } = await makeBackend(t.dir);
  backend.sendMessage(caller.id, "slow");
  const tools = nimisMcp(backend, caller.id);
  const snapshot = JSON.parse((await tools.call("get_queue", { threadId })).content[0].text);
  expect(snapshot).toMatchObject({ paused: true, revision: expect.any(String) });
  expect(snapshot.revision).not.toBe(t.revision);
  const args = { threadId, revision: snapshot.revision };
  expect((await tools.call("resume_queue", args)).isError).toBe(true);
  expect((await tools.call("edit_queued", { ...args, messageId: t.first.messageId, text: "replace" })).isError).toBe(true);
  expect(backend.getQueue(threadId).paused).toBeTruthy();
});
