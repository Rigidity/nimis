import { expect, it } from "vitest";
import type { CreateThreadInput } from "@shared/types";
import { referenceText, replyBlock } from "@shared/messageRefs";
import { parsePrReport, prActivityMessage } from "@shared/notices";
import { withSenderNote } from "@shared/threadRefs";
import { duplicateRole } from "@shared/templates";
import { joinMessage } from "@shared/plainNames";
import { codexInput } from "./codex/events";
import { FakeRunner } from "../sandbox/fakeRunner";
import { makeProject, waitFor } from "../test/helpers";
import type { Backend } from "./backend";
import { claudeContent, plainInput } from "./claude/runner";
import { nimisMcp, type NimisToolName } from "./mcp";
import type { AgentInput } from "./runner";

/** Calls one of nimis's tools as a thread's agent. */
function toolsOf(backend: Backend, self: string) {
  const tools = nimisMcp(backend, self);
  return async (name: NimisToolName, args: Record<string, unknown>) => {
    const result = await tools.call(name, args);
    expect(result.isError, result.content[0].text).toBeFalsy();
    return result.content[0].text;
  };
}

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
  const compacted = (id: string) => t.backend.getEvents(id).some(({ event }) => event.kind === "compacted");
  const parts = (id: string, index = -1) => codexInput(inputs.get(id)!.at(index)!).map(p => String(p.text));
  const names = (id: string, index = -1) => parts(id, index).flatMap(part => part.match(/\$[\w:-]+/g) ?? []);
  return { ...t, sent, idle, start, stored, compacted, parts, names };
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

it("keeps the commands the user types: first, sent directly, queued and steered", async () => {
  const t = await fixture();
  const id = await t.start("/review slow", { workspace: "worktree" });
  t.backend.sendUserMessage(id, "/review slow, again");
  t.backend.sendUserMessage(id, "/simplify");
  t.backend.sendUserMessage(id, "/security-review");
  await t.backend.sendQueuedMessage(t.backend.getQueue(id).items[0].id, "steer");
  await waitFor(() => t.sent(id).length === 4, "the queued command");
  expect(t.sent(id)).toEqual(["/review slow", "/review slow, again", "/simplify", "/security-review"]);
});

it("never runs a command a message quotes, and sends the user's reply as they wrote it", async () => {
  const t = await fixture();
  const id = await t.start("hello");
  const other = await t.start("hello");
  const messages = ["/review", "/compact now"].flatMap((text) => {
    const quoted = { threadId: other, seq: 1, title: text, author: "Claude", sent: "now", text: `${text}\n${text}` };
    return [replyBlock(quoted), `${replyBlock(quoted)}\n\n/simplify @src/mine.ts`, referenceText(quoted), `${referenceText(quoted)} and @src/mine.ts`];
  });
  for (const [i, message] of messages.entries()) {
    t.backend.sendUserMessage(id, message);
    await waitFor(() => t.sent(id).length === i + 2, "the message");
    expect(t.sent(id)[i + 1]).toBe(message);
    expect(message).toMatch(/^\[/);
    await t.idle(id);
  }
  // Passed on by another thread too.
  t.backend.sendMessage(id, messages[4], other);
  await waitFor(() => t.sent(id).length === messages.length + 2, "the other thread's message");
  expect(t.sent(id).at(-1)).toMatch(/^\[Replying to /);
  await t.idle(id);
  expect(t.compacted(id)).toBe(false);

  const command = `/review ${referenceText({ threadId: other, seq: 1, title: "Work", author: "Claude", sent: "now", text: "See /simplify" })}`;
  t.backend.sendUserMessage(id, command);
  await waitFor(() => t.sent(id).at(-1) === command, "the user's command");
});

it("keeps Nimis's own compact action, asked for by the user or a thread", async () => {
  const t = await fixture();
  const id = await t.start("hello");
  const self = await t.start("hello", { permissionMode: "bypassPermissions" });
  t.backend.sendUserMessage(id, "/compact keep the plan");
  await waitFor(() => t.sent(id).length === 2, "the user's compact");
  await t.idle(id);
  t.backend.sendUserMessage(self, "slow");
  await toolsOf(t.backend, self)("manage_thread", { threadId: id, change: { action: "compact" }, userRequested: true });
  await waitFor(() => t.sent(id).length === 3, "the thread's compact");
  expect(t.sent(id).slice(1)).toEqual(["/compact keep the plan", "/compact"]);
});

it("runs the /compact the user puts in another thread's queued message", async () => {
  const t = await fixture();
  const id = await t.start("hello");
  const self = await t.start("hello");
  t.backend.sendUserMessage(self, "slow");
  t.backend.sendUserMessage(id, "slow");
  await toolsOf(t.backend, self)("send_message", { threadId: id, text: "/compact" });
  t.backend.updateQueuedMessage(t.backend.getQueue(id).items[0].id, { editor: "desk", text: "/compact keep the plan" });
  await waitFor(() => t.sent(id).length === 3, "the edited message");
  expect(t.sent(id)[2]).toBe("/compact keep the plan");
  await waitFor(() => t.compacted(id), "the compaction");
});

it("doesn't run another thread's /compact once the user attaches a file to it", async () => {
  const t = await fixture();
  const id = await t.start("hello");
  const self = await t.start("hello");
  t.backend.sendUserMessage(self, "slow");
  t.backend.sendUserMessage(id, "slow");
  await toolsOf(t.backend, self)("send_message", { threadId: id, text: "/compact now" });
  const [item] = t.backend.getQueue(id).items;
  t.backend.updateQueuedMessage(item.id, { editor: "desk", text: item.text, attachments: [{ kind: "upload", name: "a.txt", mediaType: "text/plain", data: "aGk=" }] });
  await waitFor(() => t.sent(id).length === 3, "the message");
  expect(t.sent(id)[2]).toMatch(/^ \/compact now\n[^]*Attached file/);
  await t.idle(id);
  expect(t.compacted(id)).toBe(false);
});

it("sends a command from another thread as plain text, alone, queued with others and starting a thread", async () => {
  const t = await fixture();
  const id = await t.start("hello");
  const self = await t.start("hello");
  t.backend.sendUserMessage(self, "slow");
  const call = toolsOf(t.backend, self);
  await call("send_message", { threadId: id, text: "\n /review slow" });
  for (const text of ["/simplify", "/compact now"]) await call("send_message", { threadId: id, text });
  await waitFor(() => t.sent(id).length === 4, "the queued messages");
  expect(t.sent(id).slice(1).map((text) => text.split("\n")[0])).toEqual([" /review slow", " /simplify", " /compact now"]);
  // What's kept and shown is as it was written.
  expect(t.stored(id)[2]).toMatch(/^\/simplify\n/);
  await t.idle(id);
  expect(t.compacted(id)).toBe(false);

  const made = JSON.parse(await call("create_thread", { prompt: "/review", workspace: "local", watch: [] })) as { id: string };
  await waitFor(() => t.sent(made.id).length === 1, "the new thread");
  expect(t.sent(made.id)[0]).toMatch(/^ \/review\n/);
});

it("sends a command from any schedule as plain text, in this thread or a new one", async () => {
  const t = await fixture();
  const id = await t.start("hello");
  const input = {
    projectId: t.project.id, name: "", prompt: "/review", when: { kind: "cron" as const, cron: "0 * * * *" }, threadId: id,
    workspace: "local" as const, model: "claude-haiku-5-5", permissionMode: "auto" as const, effort: "low" as const,
  };
  await t.backend.runScheduleNow(t.backend.createSchedule(input).id);
  await waitFor(() => t.sent(id).length === 2, "the schedule");
  expect(t.sent(id)[1]).toBe(" /review");
  const made = await t.backend.runScheduleNow(t.backend.createSchedule({ ...input, threadId: null }).id);
  await waitFor(() => t.sent(made.id).length === 1, "the new thread");
  expect(t.sent(made.id)[0]).toBe(" /review");
});

it("doesn't compact from a schedule, including one saved earlier", async () => {
  const t = await fixture();
  const id = await t.start("hello");
  const input = {
    projectId: t.project.id, name: "", prompt: "/compact", when: { kind: "cron" as const, cron: "0 * * * *" }, threadId: id,
    workspace: "local" as const, model: "claude-haiku-5-5", permissionMode: "auto" as const, effort: "low" as const,
  };
  for (const prompt of [input.prompt, withSenderNote("/compact now", id)]) {
    expect(() => t.backend.createSchedule({ ...input, prompt })).toThrow("Cannot schedule compaction.");
    expect(() => t.backend.createSchedule({ ...input, prompt, threadId: null })).toThrow("Cannot schedule compaction.");
  }
  const saved = t.backend.createSchedule({ ...input, prompt: "hello" });
  t.store.saveSchedule({ ...t.store.getSchedule(saved.id)!, prompt: "/compact" });
  await expect(t.backend.runScheduleNow(saved.id)).rejects.toThrow("Cannot schedule compaction.");
  expect(t.sent(id)).toEqual(["hello"]);
});

it("sends a command a thread put in the user's queued message as plain text, also once its attachments change", async () => {
  const t = await fixture();
  const id = await t.start("hello");
  const self = await t.start("hello");
  t.backend.sendUserMessage(self, "slow");
  t.backend.sendUserMessage(id, "slow");
  t.backend.sendUserMessage(id, "hello");
  const call = toolsOf(t.backend, self);
  const queue = JSON.parse(await call("get_queue", { threadId: id }));
  await call("edit_queued", { threadId: id, revision: queue.revision, messageId: queue.items[0].id, text: "/review", userRequested: true });
  t.backend.updateQueuedMessage(queue.items[0].id, { editor: "desk", text: "/review", attachments: [] });
  await waitFor(() => t.sent(id).length === 3, "the edited message");
  expect(t.sent(id)[2]).toBe(" /review");
});

it("starts a thread with a thread-written role as plain text, and with the user's own as they wrote it", async () => {
  const t = await fixture();
  const self = await t.start("hello", { permissionMode: "bypassPermissions" });
  t.backend.sendUserMessage(self, "slow");
  const role = { kind: "role" as const, text: "/review", projectId: t.project.id, workspace: null, model: null, effort: null, permissionMode: null };
  await t.backend.proposeWorkerRole(self, { ...role, name: "Theirs" });
  await t.backend.proposeWorkerRole(self, { ...role, name: "Indented", text: "\n \n/review" });
  t.backend.createTemplate({ ...role, name: "Mine" });
  const first = async (name: string) => {
    const { id, updatedAt } = t.backend.listTemplates().find((r) => r.name === name)!;
    const made = await t.backend.createThread({ projectId: t.project.id, prompt: "this branch", workspace: "local", fromUser: true, workerRole: { id, updatedAt } });
    await waitFor(() => t.sent(made.id).length === 1, "the new thread");
    return t.sent(made.id)[0];
  };
  expect(await first("Theirs")).toBe(" /review\n\nthis branch");
  expect(await first("Indented")).toBe(" /review\n\nthis branch");
  expect(await first("Mine")).toBe("/review\n\nthis branch");
});

const codex = { model: "gpt-6-luna" } as const;

it("sends names as plain text across messages, assignments, schedules and PR updates", async () => {
  const t = await fixture();
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const id = await t.start("$first", { ...codex, workspace: "worktree" });
  expect(t.names(id)).toEqual(["$first"]);
  const other = await t.start("hello");
  const text = "See $docs, $HOME, $5 and `a=$pkg:task`";
  t.backend.sendMessage(id, text, other);
  await t.idle(id);
  expect(t.names(id)).toEqual([]);
  expect(t.parts(id).join("")).toContain(text);
  expect(t.stored(id)[1]).toContain(text);
  const made = await t.backend.createThread({ ...codex, projectId: t.project.id, prompt: text, workspace: "local" }, other);
  await t.idle(made.id);
  expect(t.names(made.id)).toEqual([]);
  const schedule = t.backend.createSchedule({
    projectId: t.project.id, name: "", prompt: text, when: { kind: "cron", cron: "0 * * * *" }, threadId: id,
    workspace: "local", ...codex, permissionMode: "auto", effort: "low",
  });
  await t.backend.runScheduleNow(schedule.id);
  await t.idle(id);
  expect(t.names(id)).toEqual([]);
  expect(t.parts(id).join("")).toContain(text);
  const note = prActivityMessage("acme/app", 1, { failed: [{ name: "$check", summary: text, url: null }], newThreads: 1, changesRequested: true, conflicts: false });
  t.backend["sendNow"](id, note, [], { note: true });
  expect(t.names(id)).toEqual([]);
  expect(t.parts(id).join("")).toContain(note);
});

it("keeps the user's names beside a handoff, reply, quoted text and file paths", async () => {
  const t = await fixture();
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const id = await t.start("previous $history");
  await t.backend.switchProvider(id, { provider: "codex", ...codex });
  const ref = { threadId: id, seq: 1, title: "$title", author: "Claude", sent: "now", text: "$quoted" };
  const mixed = joinMessage([replyBlock(ref), "quote $other", { text: "Use $mine with " + referenceText(ref) }]);
  t.backend.sendUserMessage(id, mixed.text, [{ kind: "upload", name: "$file.txt", mediaType: "text/plain", data: "aGk=" }], false, mixed.plainNames);
  await t.idle(id);
  const delivered = t.parts(id).join("");
  expect(delivered).toContain("previous $history");
  expect(delivered).toContain(mixed.text);
  expect(delivered).toContain("$file.txt");
  expect(t.names(id)).toEqual(["$mine"]);
  expect(t.stored(id).at(-1)).toBe(mixed.text);
});

it("keeps the names aligned when trimming an immediate or queued quote", async () => {
  const t = await fixture();
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const id = await t.start("hello", codex);
  const mixed = joinMessage(["  $docs.ts:1-1\necho $HOME", { text: "Use $mine" }]);
  t.backend.sendUserMessage(id, mixed.text, [], false, mixed.plainNames);
  await t.idle(id);
  t.backend.sendUserMessage(id, "slow");
  t.backend.sendUserMessage(id, mixed.text, [], false, mixed.plainNames);
  await waitFor(() => t.sent(id).length === 4, "the queued quote");
  for (const index of [1, 3]) {
    expect(t.names(id, index)).toEqual(["$mine"]);
    expect(t.parts(id, index).join("")).toContain(mixed.text.trim());
  }
});

it("keeps plain names through queue edits and steering", async () => {
  const t = await fixture();
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const id = await t.start("hello", codex);
  const self = await t.start("hello");
  t.backend.sendUserMessage(self, "slow");
  t.backend.sendUserMessage(id, "slow");
  const mixed = joinMessage(["$title — $choice", { text: "Use $mine" }]);
  t.backend.sendUserMessage(id, mixed.text, [], false, mixed.plainNames);
  const [item] = t.backend.getQueue(id).items;
  t.backend.updateQueuedMessage(item.id, { editor: "w", text: "$also " + mixed.text + " and $title" });
  t.backend.updateQueuedMessage(item.id, { editor: "w", text: "$also " + mixed.text.slice("$title ".length) + " and $title" });
  await t.backend.sendQueuedMessage(item.id, "steer");
  expect(t.names(id)).toEqual(["$also", "$mine", "$title"]);
  t.backend.sendUserMessage(id, "$old");
  const call = toolsOf(t.backend, self);
  const queue = JSON.parse(await call("get_queue", { threadId: id }));
  await call("edit_queued", { threadId: id, revision: queue.revision, messageId: queue.items[0].id, text: "Read $docs", userRequested: true });
  t.backend.updateQueuedMessage(queue.items[0].id, { editor: "w", text: "Read $docs and $mine" });
  await waitFor(() => t.sent(id).length === 4, "the edit");
  expect(t.names(id)).toEqual(["$mine"]);
  expect(t.stored(id).at(-1)).toBe("Read $docs and $mine");
});

it("keeps the names the user supplies in a role and in the assignment", async () => {
  const t = await fixture();
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const self = await t.start("hello", { permissionMode: "bypassPermissions" });
  t.backend.sendUserMessage(self, "slow");
  const role = { kind: "role" as const, text: "$docs", projectId: t.project.id, workspace: null, model: null, effort: null, permissionMode: null };
  await t.backend.proposeWorkerRole(self, { ...role, name: "Theirs" });
  t.backend.createTemplate({ ...role, name: "Mine" });
  for (const role of t.backend.listTemplates()) t.backend.createTemplate(duplicateRole(role));
  for (const { id, name } of t.backend.listTemplates()) {
    const workerRole = t.backend.updateTemplate(id, { text: "\n$docs and $extra" });
    const made = await t.start("$mine", { ...codex, workerRole });
    expect(t.stored(made)[0]).toBe("$docs and $extra\n\n$mine");
    expect(t.names(made)).toEqual(name.startsWith("Mine") ? ["$docs", "$extra", "$mine"] : ["$extra", "$mine"]);
  }
});

it("keeps the editor's choice when a queued name is retyped with the same spelling", async () => {
  const t = await fixture();
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const id = await t.start("hello", codex);
  t.backend.sendUserMessage(id, "slow");
  t.backend.sendUserMessage(id, "$docs", [], false, [0]);
  const [item] = t.backend.getQueue(id).items;
  t.backend.updateQueuedMessage(item.id, { editor: "w", text: "$docs", plainNames: [0] });
  expect(t.store.getQueued(item.id)?.origin?.plainNames).toEqual([0]);
  t.backend.updateQueuedMessage(item.id, { editor: "w", text: "$docs", plainNames: [] });
  expect(t.store.getQueued(item.id)?.directEdit).toBeFalsy();
  await t.backend.sendQueuedMessage(item.id, "steer");
  expect(t.names(id)).toEqual(["$docs"]);
});

it("keeps the corresponding name when saving several queue edits together", async () => {
  const t = await fixture();
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const id = await t.start("hello", codex);
  t.backend.sendUserMessage(id, "slow");
  const mixed = joinMessage([{ text: "Use $docs" }, "Why $docs? — Yes"], "\n");
  for (const text of ["Please\n" + mixed.text + " thanks", "Please\nUse $docs", "Why $docs? — Yes"]) {
    t.backend.sendUserMessage(id, mixed.text, [], false, mixed.plainNames);
    const item = t.backend.getQueue(id).items.at(-1)!;
    t.backend.updateQueuedMessage(item.id, { editor: "w", text });
    expect(t.store.listQueue(id).at(-1)?.origin?.plainNames).toEqual(text.includes("Why") ? [text.lastIndexOf("$")] : []);
    t.backend.updateQueuedMessage(item.id, { editor: "w", text: "  $docs $docs ", plainNames: [8] });
    expect(t.store.listQueue(id).at(-1)).toMatchObject({ text: "$docs $docs", origin: { plainNames: [6] } });
  }
});

it.each(["idle", "queued"])("keeps a command a thread put in the user's message plain when it's sent again (%s)", async (when) => {
  const t = await fixture();
  const id = await t.start("hello");
  // As stored once a thread rewrote the user's queued message.
  t.store.appendEvent(id, { kind: "user", text: " /review now", uuid: "u", fromUser: true });
  t.store.appendEvent(id, { kind: "turn-end", ok: false, durationMs: 0, turns: 1, sessionCostUsd: null, answers: ["u"], unread: ["u"] });
  if (when === "queued") t.backend.sendUserMessage(id, "slow");
  t.backend.resendMessage(id, "u");
  await waitFor(() => t.sent(id).some((text) => text.includes("review")), "the message sent again");
  expect(t.sent(id).at(-1)).toBe(" /review now");
});
