import { expect, it } from "vitest";
import type { CreateThreadInput } from "@shared/types";
import { referenceText, replyBlock } from "@shared/messageRefs";
import { parsePrReport, prActivityMessage } from "@shared/notices";
import { FakeRunner } from "../sandbox/fakeRunner";
import { makeProject, waitFor } from "../test/helpers";
import { claudeContent, plainInput } from "./claude/runner";
import { nimisMcp, type NimisToolName } from "./mcp";
import type { AgentInput } from "./runner";

/** A backend that records what each thread's Claude session is sent. */
async function fixture() {
  const inputs = new Map<string, AgentInput[]>();
  const t = await makeProject({
    backend: { sweepIntervalMs: 0, snoozeTimer: false, scheduleTimer: false, findAgent: () => "/fake/agent" },
    runner(thread, hooks) {
      const runner = new FakeRunner(thread, hooks, { timeScale: 0.02 });
      const send = runner.send.bind(runner);
      runner.send = (input, uuid, priority) => {
        inputs.set(thread.id, [...(inputs.get(thread.id) ?? []), input]);
        send(input, uuid, priority);
      };
      return runner;
    },
  });
  const sent = (id: string) => (inputs.get(id) ?? []).map((i) => plainInput(i).text);
  const idle = (id: string) => waitFor(() => t.backend.getThread(id)?.status === "idle", "the turn to end");
  const start = async (prompt: string, over: Partial<CreateThreadInput> = {}) => {
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", fromUser: true, ...over });
    await waitFor(() => sent(id).length === 1, "the first message");
    await idle(id);
    return id;
  };
  const stored = (id: string) => t.backend.getEvents(id).flatMap(({ event }) => event.kind === "user" ? [event.text] : []);
  return { ...t, sent, idle, start, stored };
}

it("keeps the user's @-mentions, now and from the queue", async () => {
  const t = await fixture();
  const id = await t.start("Read @src/a.ts");
  t.backend.sendUserMessage(id, "slow, then @src/b.ts");
  t.backend.sendUserMessage(id, "@src/c.ts next");
  await waitFor(() => t.sent(id).length === 3, "the queued message");
  expect(t.sent(id)).toEqual(["Read @src/a.ts", "slow, then @src/b.ts", "@src/c.ts next"]);
});

it("sends what the user's message quotes as plain text, beside their own @-mentions", async () => {
  const t = await fixture();
  const quoted = { threadId: "a", seq: 1, title: "@src/title.ts", author: "Claude", sent: "now", text: "@src/a.ts and\n@src/b.ts" };
  const message = `${replyBlock(quoted)}\n\n@src/mine.ts vs ${referenceText(quoted)}`;
  const id = await t.start(message);
  t.backend.sendUserMessage(id, "slow");
  t.backend.sendUserMessage(id, message);
  await waitFor(() => t.sent(id).length === 3, "the queued message");
  for (const text of [t.sent(id)[0], t.sent(id)[2]]) {
    expect(text).toContain("> @ src/a.ts and\n> @ src/b.ts");
    expect(text.match(/(?<![!-~])@[^\s@]+/g)).toEqual(["@src/mine.ts"]);
  }
});

it("keeps the user's @-mentions in a new worktree and when steering", async () => {
  const t = await fixture();
  const id = await t.start("slow, with @src/a.ts", { workspace: "worktree" });
  expect(t.sent(id)).toEqual(["slow, with @src/a.ts"]);
  t.backend.sendUserMessage(id, "slow");
  t.backend.sendUserMessage(id, "@src/b.ts too");
  await t.backend.sendQueuedMessage(t.backend.getQueue(id).items[0].id, "steer");
  await waitFor(() => t.sent(id).length === 3, "the steered message");
  expect(t.sent(id)[2]).toBe("@src/b.ts too");
});

it("sends a handoff as plain text ahead of the user's own message", async () => {
  const t = await fixture();
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const id = await t.start("hello", { model: "gpt-6-luna" });
  const other = await t.start("hello");
  t.backend.renameThread(other, "Fix @src/title.ts now");
  t.store.setWatch(id, other, ["finished"], Date.now());
  t.backend.sendMessage(id, "@src/a.ts and\n @src/b.ts", other);
  await waitFor(() => t.sent(id).length === 2, "the message");
  await t.idle(id);
  await t.backend.switchProvider(id, { provider: "claude", model: "claude-haiku-5-5" });
  t.backend.sendUserMessage(id, "Carry on with @src/mine.ts");
  await waitFor(() => t.sent(id).length === 3, "the handoff");
  const text = t.sent(id)[2];
  expect(text).toContain("@ src/a.ts");
  expect(text).toContain("Fix @ src/title.ts now");
  expect(text).toMatch(/\nCarry on with @src\/mine\.ts$/);
  expect(text.match(/(?<![!-~])@[^\s@]+/g)).toEqual(["@src/mine.ts"]);
});

it("saves the role a thread writes as plain text, and leaves the user's roles alone", async () => {
  const t = await fixture();
  const self = await t.start("hello", { permissionMode: "bypassPermissions" });
  t.backend.sendUserMessage(self, "slow");
  const role = { kind: "role" as const, name: "Reviewer", text: "Follow @docs/a.md", projectId: t.project.id, workspace: null, model: null, effort: null, permissionMode: null };
  await t.backend.proposeWorkerRole(self, role);
  t.backend.createTemplate({ ...role, name: "Mine" });
  expect(t.backend.listTemplates().map((r) => [r.name, r.text]).sort()).toEqual([["Mine", "Follow @docs/a.md"], ["Reviewer", "Follow @ docs/a.md"]]);
});

it("sends other threads' messages, new threads' prompts and schedules as plain text", async () => {
  const t = await fixture();
  const id = await t.start("hello");
  const other = await t.start("hello");
  t.backend.sendMessage(id, "See @src/a.ts", other);
  await waitFor(() => t.sent(id).length === 2, "the message");
  expect(t.sent(id)[1]).toMatch(/^See @ src\/a\.ts/);
  // What's kept and shown is as it was written.
  expect(t.stored(id)[1]).toMatch(/^See @src\/a\.ts/);
  await t.idle(id);

  const made = await t.backend.createThread({ projectId: t.project.id, prompt: "@src/a.ts", workspace: "local" }, other);
  await waitFor(() => t.sent(made.id).length === 1, "the new thread");
  expect(t.sent(made.id)[0]).toMatch(/^@ src\/a\.ts/);

  const schedule = t.backend.createSchedule({
    projectId: t.project.id, name: "", prompt: "Check @src/a.ts", when: { kind: "cron", cron: "0 * * * *" }, threadId: id,
    workspace: "local", model: "claude-haiku-5-5", permissionMode: "auto", effort: "low",
  });
  await t.backend.runScheduleNow(schedule.id);
  await waitFor(() => t.sent(id).length === 3, "the schedule");
  expect(t.sent(id)[2]).toBe("Check @ src/a.ts");
});

it("sends a PR's failed checks as plain text, and still recognizes the note", async () => {
  const t = await fixture();
  const id = await t.start("hello");
  const activity = { failed: [{ name: "@check", summary: "see\n@src/a.ts @@/../b.ts", url: null }], newThreads: 0, changesRequested: false, conflicts: false };
  const note = prActivityMessage("acme/app", 1, activity);
  (t.backend as unknown as { sendNow(id: string, text: string, files: [], how: { note: true }): void }).sendNow(id, note, [], { note: true });
  await waitFor(() => t.sent(id).length === 2, "the note");
  expect(t.sent(id)[1]).toContain("see\n    @ src/a.ts @@ /../b.ts");
  expect(t.stored(id)[1]).toBe(note);
  expect(parsePrReport(t.stored(id)[1])?.activity).toEqual(activity);
});

it("sends the user's queued message as plain text once a thread rewrites it", async () => {
  const t = await fixture();
  const id = await t.start("hello");
  const self = await t.start("slow");
  t.backend.sendUserMessage(self, "slow");
  t.backend.sendUserMessage(id, "slow");
  t.backend.sendUserMessage(id, "Read @src/a.ts");
  const tools = nimisMcp(t.backend, self);
  const call = async (name: NimisToolName, args: Record<string, unknown>) => {
    const result = await tools.call(name, { threadId: id, ...args });
    expect(result.isError, result.content[0].text).toBeFalsy();
    return JSON.parse(result.content[0].text);
  };
  const queue = await call("get_queue", {});
  await call("edit_queued", { revision: queue.revision, messageId: queue.items[0].id, text: "Read @src/b.ts", userRequested: true });
  await waitFor(() => t.sent(id).length === 3, "the edited message");
  expect(t.sent(id)[2]).toBe("Read @ src/b.ts");
});

it("sends quoted history and notes as plain text beside the user's own words", () => {
  const input: AgentInput = { fromUser: true, text: "Read @src/a.ts", preferences: "Earlier:\n> @src/b.ts", images: [] };
  expect(claudeContent(plainInput(input))).toEqual([{ type: "text", text: "Earlier:\n> @ src/b.ts" }, { type: "text", text: "Read @src/a.ts" }]);
});
