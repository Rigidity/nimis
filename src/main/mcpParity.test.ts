// Every registered tool needs a real invocation below. There is no role allowlist or snapshot.
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { shippingQuestion } from "@shared/questions";
import type { RunnerHooks } from "./runner";
import { commit, makeClone, makeProject, waitFor } from "../test/helpers";
import { feedSdk } from "../test/sdkEvents";
import { FakeRunner } from "../sandbox/fakeRunner";
import { NIMIS_TOOL_NAMES, type NimisToolName } from "./mcp";

async function fixture(now?: () => number, snoozeTimer = false) {
  const agents = new Map<string, FakeRunner>();
  const sessions = new Map<string, RunnerHooks>();
  const wake = vi.fn(async () => "started" as const);
  const fetch = vi.fn(async () => new Response("ok"));
  const t = await makeProject({
    backend: { fetch, wake, now, snoozeTimer, scheduleTimer: false, trackerTickMs: 0 },
    runner(thread, hooks) {
      sessions.set(thread.id, hooks);
      const runner = new FakeRunner(thread, hooks);
      // Hold every turn open. Only the test controls when consent or ownership changes.
      agents.set(thread.id, runner);
      runner.send = () => {};
      return runner;
    },
  });
  const { backend, project } = t;
  onTestFinished(() => backend.shutdown());
  const start = async (projectId: string) => {
    const { id } = await backend.createThread({ projectId, prompt: "hello", workspace: "local", permissionMode: "default" });
    await waitFor(() => sessions.has(id), "session ready");
    return id;
  };
  const assistant = await backend.createAssistant({ permissionMode: "default" });
  const ordinary = await start(project.id);
  backend.sendMessage(assistant.id, "hello");
  await waitFor(() => sessions.has(assistant.id), "assistant session ready");
  return { ...t, assistant: assistant.id, ordinary, home: assistant.projectId, start, fetch, wake, sessions, agents, session: (id: string) => sessions.get(id)!.nimis };
}

const slots = ["request_slot", "release_slot", "list_slots", "prioritize_slot"];
const beads = ["list_beads", "show_bead", "link_bead", "change_bead"];

it("offers the entire registry with identical schemas and safety hints for equivalent scope", async () => {
  const t = await fixture();
  const describe = (id: string) => t.session(id).server().tools.map(({ shape, run, ...metadata }) => {
    expect(run).toBeTypeOf("function");
    return { ...metadata, schema: z.toJSONSchema(z.object(shape)) };
  });
  for (const buildSlots of [null, 1]) {
    await t.backend.updateSettings({ buildSlots });
    for (const access of ["off", "read", "write"] as const) {
      // The actual assistant home has no repository. Supply equivalent project access
      // to exercise all registration branches, then check the real home separately.
      const scoped = vi.spyOn(t.backend, "beadAccess").mockReturnValue(access === "off" ? undefined : { ...t.project, beads: access });
      try {
        const ordinary = describe(t.ordinary);
        expect(describe(t.assistant)).toEqual(ordinary);
        const expected = NIMIS_TOOL_NAMES.filter(name =>
          (!slots.includes(name) || buildSlots !== null) &&
          (!beads.includes(name) || (access !== "off" && (access === "write" || name !== "change_bead"))));
        expect(ordinary.map(tool => tool.name).sort()).toEqual(expected.sort());
      } finally {
        scoped.mockRestore();
      }
    }
  }
  t.store.updateProject(t.project.id, { beads: "write" });
  expect(describe(t.ordinary).map(tool => tool.name).sort()).toEqual([...NIMIS_TOOL_NAMES].sort());
  expect(describe(t.assistant).map(tool => tool.name).sort()).toEqual(NIMIS_TOOL_NAMES.filter(n => !beads.includes(n)).sort());
});

it.each(["ordinary", "assistant"] as const)("keeps one informed decision for shared changes by %s", async role => {
  const t = await fixture();
  const self = t[role];
  const hooks = t.sessions.get(self)!;
  const signal = new AbortController().signal;
  const ask = (name: string, args = {}, userOnly = false, safety: "check" | null = null, reason?: string) =>
    hooks.requestApproval("mcp__nimis__" + name, args, "call", reason, signal, undefined, safety, userOnly);
  async function deferred(call: ReturnType<typeof ask>) {
    expect(t.backend.pendingApprovals()).toHaveLength(0);
    expect(await call).toMatchObject({ allow: true });
  }
  async function prompted(call: ReturnType<typeof ask>) {
    const [card] = t.backend.pendingApprovals();
    expect(card).toBeDefined();
    t.backend.resolveApproval(card.id, false);
    expect(await call).toMatchObject({ allow: false });
  }
  const args = { threadId: await t.start(t.project.id), minutes: 5 };
  await deferred(ask("snooze_thread", args));
  const change = hooks.nimis.call("snooze_thread", args);
  const cards = t.backend.pendingApprovals();
  expect(cards).toHaveLength(1);
  expect(cards[0].input).toMatchObject({ threadId: args.threadId, snoozedUntil: expect.any(String) });
  t.backend.resolveApproval(cards[0].id, false);
  expect((await change).isError).toBe(true);
  expect(t.thread(args.threadId)?.snoozedUntil).toBeNull();
  await deferred(ask("unsnooze_thread", args));
  await deferred(ask("quiet_updates", { minutes: 5 }));
  await prompted(ask("snooze_thread", args, true));
  await prompted(ask("snooze_thread", args, false, "check"));
  await prompted(ask("snooze_thread", args, false, null, "provider warning"));
  for (const name of ["create_schedule", "update_schedule"]) {
    await deferred(ask(name, { input: { projectId: role === "ordinary" ? t.home : t.project.id } }));
    await prompted(ask(name, { input: { projectId: t.thread(self)!.projectId } }));
  }
  await prompted(ask("run_schedule_now"));
  await t.backend.updateSettings({ buildSlots: 1 });
  const slotId = await t.backend.requestSlot(args.threadId, "build", null, signal);
  await deferred(ask("release_slot", { slotId }));
  await deferred(ask("prioritize_slot", { slotId }));
  t.backend.slots.release(args.threadId, slotId);
  const own = await t.backend.requestSlot(self, "test", null, signal);
  await prompted(ask("release_slot", { slotId: own }));
  t.store.updateThread(self, { permissionMode: "acceptEdits" });
  await deferred(ask("quiet_updates", { minutes: 5 }));
  await prompted(hooks.requestApproval("mcp__nimis__quiet_updates", { minutes: 5 }, "call", undefined, signal, "helper"));
  t.store.updateThread(self, { permissionMode: "plan" });
  await prompted(ask("snooze_thread", args));
});

// Exercise provider dispatch and cached/direct calls separately. Every outcome has an
// independent expectation so a symmetric bypass or denial also fails.
for (const path of ["server", "direct"] as const) {
  it.each(["ordinary", "assistant"] as const)(`${path} enforces equivalent authority for %s`, async role => {
    const t = await fixture();
    const { backend, session } = t;
    const self = t[role];
    const other = self === t.assistant ? t.ordinary : t.assistant;
    const tools = session(self);
    const exercised = new Set<NimisToolName>();
    const project = (await backend.addProject(makeClone(t.dir).clone)).id;
    const threadId = await t.start(project);
    const target = { threadId };
    await backend.updateSettings({ buildSlots: 1 });

    async function invoke(name: NimisToolName, args: Record<string, unknown> = {}, denial?: RegExp) {
      const tool = tools.server().tools.find(tool => tool.name === name);
      // Even disabled Beads tools can arrive from a cached session.
      if (!tool && !beads.includes(name)) throw new Error(`Missing ${name} for ${role}`);
      const result = path === "direct" || !tool
        ? await tools.call(name, args)
        : await tool.run(z.object(tool.shape).parse(args));
      const part = result.content[0];
      if (part.type !== "text") throw new Error(name);
      expect(!!result.isError, `${role} ${name}: ${part.text}`).toBe(!!denial);
      if (denial) expect(part.text, name).toMatch(denial);
      exercised.add(name);
      return part.text;
    }

    // Resolve a real user-only card, never an agent assertion about consent.
    async function decide(call: Promise<string>, allow: boolean) {
      const [request] = backend.pendingApprovals();
      expect(request?.threadId).toBe(self);
      expect(request.reason).toMatch(/Only the user/);
      expect(() => backend.answerForThread(other, self, request.id, { allow: true })).toThrow(/Only the user|private/);
      backend.resolveApproval(request.id, allow);
      return call;
    }

    expect(JSON.parse(await invoke("current_thread")).id).toBe(self);
    expect(await invoke("list_projects")).not.toContain(t.home);
    await invoke("add_project", { path: t.repo });
    await invoke("list_threads");
    expect(JSON.parse(await invoke("desktop_work")).jobs).toEqual([]);
    await invoke("manage_desktop_work", {action:"start",request:crypto.randomUUID(),device:crypto.randomUUID()}, /pair the desktops/);
    await invoke("get_usage");
    await invoke("get_thread", target);
    await invoke("get_events", target);
    await invoke("search_thread", { threadId, query: "hello" });
    await invoke("get_queue", target);
    await invoke("list_tasks", target);
    await invoke("get_changes", target, /Inspection unavailable/);
    await invoke("get_diff", { threadId, section: "staged", path: "a" }, /Inspection unavailable/);
    await invoke("read_message", { threadId, seq: 1, offset: 0, proof: "forged" }, /Inspection unavailable/);
    const workerTree = await backend.createThread({ projectId: project, prompt: "inspect", workspace: "worktree", permissionMode: "default" });
    const tree = { threadId: workerTree.id };
    await waitFor(() => t.sessions.has(workerTree.id), "worktree ready");
    const report = "Inspection result. ".repeat(50);
    t.store.appendEvent(workerTree.id, { kind: "reply", blocks: [{ type: "text", text: report }] });
    const cursor = JSON.parse(await invoke("get_events", tree)).items[0].read_message;
    expect(JSON.parse(await invoke("read_message", { ...tree, ...cursor })).text).toBe(report);
    commit(t.thread(workerTree.id)!.worktreePath!, "code.ts", "one line\n");
    const file = { section: "committed", path: "code.ts" };
    expect(JSON.parse(await invoke("get_changes", tree)).items).toContainEqual({ ...file, added: 1, removed: 0 });
    expect(JSON.parse(await invoke("get_diff", { ...tree, ...file })).hunks).toEqual([{ oldStart: 0, newStart: 1, added: 1, removed: 0 }]);
    await invoke("wake_user", { requestId: "disabled", message: "test" }, /alarms are off|desktop app/);
    expect(t.wake).not.toHaveBeenCalled();
    await backend.updateSettings({ wakeAlarms: true });
    expect(JSON.parse(await invoke("wake_user", { requestId: "enabled", message: "test" })).alarm).toBe("started");
    expect(t.wake).toHaveBeenCalledTimes(1);
    await invoke("relaunch_nimis", {}, /desktop app/);
    await invoke("list_beads", { view: "ready" }, /disabled/);
    await invoke("show_bead", { id: "test-1" }, /disabled/);
    await invoke("link_bead", { id: null }, /disabled/);
    await invoke("change_bead", { change: { action: "create", title: "test" } }, /disabled/);

    for (const [name, args] of [
      ["read_code", { path: "README.md" }], ["search_code", { query: "hi" }], ["git_log", {}],
    ] as const) {
      expect(await invoke(name, { project, ...args })).toContain("origin/main");
      await invoke(name, { project: t.home, ...args }, /No project/);
    }

    async function checkPrompt(id: string, words: string) {
      await waitFor(() => t.sessions.has(id), "prompt session");
      const { item } = backend.trackerFor(id).track({ title: "Task", nextStep: "Review" });
      const messages = () => backend.getEvents(id).flatMap(({ event }) => event.kind === "user" ? [event] : []);
      expect(messages().filter(e => e.text.includes(words) && e.fromUser)).toEqual([]);
      expect(t.store.getTrackedWork(item.id)).not.toHaveProperty("grant");
      backend.sendUserMessage(id, "fresh ship instruction");
      await backend.sendQueuedMessage(t.store.listQueue(id)[0].id, "steer");
      expect(messages().at(-1)).toMatchObject({ text: "fresh ship instruction", fromUser: true });
      backend.trackerFor(id).close(item.id, "done", "Reviewed");
    }

    const create = { project, workspace: "local", prompt: "ship docs", watch: [], permissionMode: "bypassPermissions" };
    await invoke("create_thread", create, /allows more/);
    const count = backend.listThreads().length;
    const starting = invoke("create_thread", { ...create, permissionMode: "default" }, /permissions changed/);
    t.store.updateThread(self, { permissionMode: "plan" });
    await starting;
    expect(backend.listThreads()).toHaveLength(count);
    t.store.updateThread(self, { permissionMode: "default" });
    const child = JSON.parse(await invoke("create_thread", { ...create, permissionMode: "default" }));
    expect(t.thread(child.id)?.permissionMode).toBe("default");
    await checkPrompt(child.id, create.prompt);
    await invoke("complete_worker", { threadId: child.id, completionToken: "forged", fullyResolved: true }, /No current review/);
    await invoke("rename_thread", { threadId, title: "review" });
    const link = "PRJ-42";
    await invoke("link", { threadId, target: link });
    await invoke("set_link_role", { threadId, link, role: "reviewing" });
    await invoke("unlink", { threadId, link });

    const send = async (text: string) => JSON.parse(await invoke("send_message", { threadId, text }));
    const first = await send("first");
    const second = await send("second");
    await invoke("remove_queued", { threadId, ...first }, /Queue changed/);
    const moved = JSON.parse(await invoke("move_queued", { threadId, ...second, neighborId: first.messageId }));
    const edited = JSON.parse(await invoke("edit_queued", { threadId, ...moved, text: "revised" }));
    await invoke("remove_queued", { threadId, ...edited });
    const foreign = backend.sendAgentMessage(threadId, "foreign", other)!;
    await invoke("remove_queued", { threadId, ...foreign }, /own untouched/);
    expect(t.store.getQueued(foreign.messageId)?.text).toBe("foreign");
    await invoke("resume_queue", { threadId, revision: foreign.revision }, /paused queue/);
    await invoke("stop_task", { threadId, taskId: "a", toolUseId: "b", confirm: true }, /stoppable/);

    const stop = vi.spyOn(t.agents.get(self)!, "stopTask").mockResolvedValue();
    const task = { threadId: self, taskId: "task", toolUseId: "call", confirm: true };
    feedSdk(backend, self, { type: "system", subtype: "task_started", task_id: task.taskId,
      tool_use_id: task.toolUseId, description: "build", task_type: "local_bash", is_backgrounded: true });
    await invoke("stop_task", { ...task, toolUseId: "old" }, /stoppable/);
    expect(stop).not.toHaveBeenCalled();
    await invoke("stop_task", task);
    expect(stop).toHaveBeenCalledExactlyOnceWith(task.taskId);

    const work = { title: "docs", nextStep: "review", pr: "acme/app#12" };
    const id = JSON.parse(await invoke("track_work", work)).item.id;
    const secret = backend.trackerFor(other).track(work).item.id;
    expect(JSON.parse(await invoke("list_work"))).toMatchObject([{ id }]);
    await invoke("track_work", { id: secret, title: "changed" }, /No tracked/);
    for (const name of ["grant_work_mode", "end_work_mode"]) {
      expect(t.session(self).server().tools.map(tool => tool.name)).not.toContain(name);
      for (const target of [id, secret]) {
        const result = await t.session(self).call(name as NimisToolName, { id: target, words: "ship docs", mode: "ship" });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("no tool");
        expect(t.store.getTrackedWork(target)).not.toHaveProperty("grant");
      }
    }
    backend.sendMessage(self, "ship docs", other);
    await backend.sendQueuedMessage(t.store.listQueue(self)[0].id, "steer");
    const last = () => backend.getEvents(self).filter(e => e.event.kind === "user").at(-1)?.event;
    expect(last()).not.toHaveProperty("fromUser");
    backend.sendUserMessage(self, "ship docs");
    await backend.sendQueuedMessage(t.store.listQueue(self)[0].id, "steer");
    expect(last()).toMatchObject({ fromUser: true });
    expect(t.store.getTrackedWork(id)).not.toHaveProperty("mode");
    await invoke("track_work", { id, pr: "acme/app#13" });
    const close = { status: "done", outcome: "reviewed" };
    await invoke("close_work", { id: secret, ...close }, /No tracked/);
    await invoke("close_work", { id, ...close });
    expect(t.store.getTrackedWork(secret)?.status).toBe("open");
    t.store.updateThread(self, { permissionMode: "plan" });
    await invoke("track_work", work, /unavailable/);
    await invoke("snooze_thread", { threadId, minutes: 1 }, /unavailable/);
    await invoke("unsnooze_thread", target, /unavailable/);
    await invoke("notify_user", { message: "test" }, /unavailable/);
    t.store.updateThread(self, { permissionMode: "default" });
    await invoke("notify_user", { message: "test" }, /phone notifications/);
    await backend.updateSettings({ ntfyTopic: "https://example.invalid/parity" });
    expect(await invoke("notify_user", { message: "test" })).toBe("Sent.");
    expect(t.fetch).toHaveBeenCalled();
    if (role === "ordinary") backend.watchThread(other, self, ["needs-input"]);
    const until = Date.now() + 60_000;
    const snooze = { threadId, until };
    await decide(invoke("snooze_thread", snooze, /approve/), false);
    expect(t.thread(threadId)?.snoozedUntil).toBeNull();
    const receipt = JSON.parse(await decide(invoke("snooze_thread", snooze), true));
    expect(receipt).toMatchObject({ threadId, changed: true, snoozedUntil: new Date(until).toISOString() });
    expect(t.thread(threadId)?.snoozedUntil).toBe(until);
    await decide(invoke("unsnooze_thread", target, /approve/), false);
    expect(t.thread(threadId)?.snoozedUntil).toBe(until);
    expect(JSON.parse(await decide(invoke("unsnooze_thread", target), true))).toEqual({ threadId, changed: true, snoozedUntil: null });
    expect(t.thread(threadId)?.snoozedUntil).toBeNull();
    expect(JSON.parse(await invoke("unsnooze_thread", target)).changed).toBe(false);

    await decide(invoke("quiet_updates", { minutes: 1 }, /approve/), false);
    expect(backend.getSettings().assistantUpdatesQuietUntil).toBeNull();
    expect(await decide(invoke("quiet_updates", { minutes: 1 }), true)).toMatch(/held until/);
    expect(backend.getSettings().assistantUpdatesQuietUntil).toBeGreaterThan(0);

    const resume = invoke("quiet_updates", { minutes: 0 });
    expect(backend.pendingApprovals()[0].reason).toMatch(/resume.*GitHub/i);
    await decide(resume, true);
    expect(backend.getSettings().assistantUpdatesQuietUntil).toBeNull();

    const { slotId } = JSON.parse(await invoke("request_slot", { label: "test" }));
    expect(JSON.parse(await invoke("list_slots")).held[0]).toMatchObject({ threadId: self, interactive: true });
    const waiting = backend.requestSlot(threadId, "waiting", null);
    const slot = { slotId: backend.slots.state().waiting[0].slotId };
    await decide(invoke("prioritize_slot", slot, /approve/), false);
    expect(backend.slots.state().waiting[0].prioritized).toBeUndefined();
    await decide(invoke("prioritize_slot", slot), true);
    expect(backend.slots.state().waiting[0].prioritized).toBe(true);
    const staleRelease = invoke("release_slot", slot, /changed/);
    expect(backend.pendingApprovals()[0].input).toMatchObject({ project: t.store.getProject(project)!.name, title: "review" });
    expect(backend.slots.release(self, slotId)).toBe(true);
    await decide(staleRelease, true);
    expect(backend.slots.state().held[0].slotId).toBe(slot.slotId);
    const held = { slotId: await waiting };
    await decide(invoke("release_slot", held, /approve/), false);
    expect(backend.slots.state().held[0].threadId).toBe(threadId);
    await decide(invoke("release_slot", held), true);
    expect(backend.slots.state().held).toEqual([]);
    const ownSlot = JSON.parse(await invoke("request_slot", { label: "again" }));
    await invoke("release_slot", { slotId: ownSlot.slotId });

    const when = { kind: "cron", cron: "@daily" } as const;
    const input = { projectId: project, name: "test", prompt: "report", threadId: null, workspace: "local",
      model: "claude-haiku-5-5", permissionMode: "default", effort: "low", when } as const;
    const schedule = { input, confirm: true, requestId: "request" };
    await invoke("preview_schedule", { when });
    await invoke("create_schedule", { ...schedule, input: { ...input, permissionMode: "auto" } }, /permissions/);
    await decide(invoke("create_schedule", schedule, /approve/), false);
    expect(backend.listSchedules()).toEqual([]);
    const created = JSON.parse(await decide(invoke("create_schedule", schedule), true));
    const revision = (id = created.id) => ({ id, confirm: true, expectedUpdatedAt: backend.listSchedules()[0].updatedAt });
    expect(JSON.parse(await invoke("list_schedules", { projectId: project })).schedules[0].managed).toBe(true);
    expect(backend.scheduleTools.listFor(other, project)).toEqual([]);
    expect(() => backend.scheduleTools.deleteFor(other, created.id, created.updatedAt)).toThrow(/manage/);
    const replace = invoke("update_schedule", { ...revision(), input: { ...input, name: "changed" } }, /approve/);
    expect(backend.pendingApprovals()[0].input).toMatchObject({
      operation: "replace", previous: { id: created.id, name: input.name }, name: "changed",
      project: t.store.getProject(project)!.name, destination: "New thread", timeZone: expect.any(String),
    });
    await decide(replace, false);
    const replacement = { ...input, name: "changed", prompt: "updated report" };
    expect(backend.listSchedules()[0]).toMatchObject({ prompt: input.prompt, updatedAt: created.updatedAt });
    await decide(invoke("update_schedule", { ...revision(), input: replacement }), true);
    expect(backend.listSchedules()[0]).toMatchObject({ name: replacement.name, prompt: replacement.prompt });
    expect(revision().expectedUpdatedAt).toBeGreaterThan(created.updatedAt);
    await invoke("set_schedule_paused", { ...revision(), paused: true });
    const run = JSON.parse(await invoke("run_schedule_now", revision()));
    expect(t.thread(run.threadId)?.parentId).toBe(self);
    expect(backend.getEvents(run.threadId).some(({event}) => event.kind === "user" && event.text.includes(replacement.prompt))).toBe(true);
    await checkPrompt(run.threadId, replacement.prompt);
    await invoke("delete_schedule", revision());
    expect(backend.listSchedules()).toEqual([]);

    const existing = await t.start(project);
    feedSdk(backend, existing, { type: "result", subtype: "success", is_error: false });
    const targetSchedule = JSON.parse(await decide(invoke("create_schedule", {
      ...schedule, requestId: "existing", input: { ...input, threadId: existing },
    }), true));
    await invoke("run_schedule_now", revision(targetSchedule.id));
    await checkPrompt(existing, input.prompt);
    await invoke("delete_schedule", revision(targetSchedule.id));

    const secondSchedule = JSON.parse(await decide(invoke("create_schedule", { ...schedule, requestId: "second" }), true));
    const staleUpdate = invoke("update_schedule", { id: secondSchedule.id, expectedUpdatedAt: secondSchedule.updatedAt,
      confirm: true, input: replacement }, /manage/);
    backend.updateSchedule(secondSchedule.id, { ...input, name: "user edit" });
    await decide(staleUpdate, true);
    expect(backend.listSchedules()[0].name).toBe("user edit");

    // Both callers target an ordinary worker, never the private assistant.
    const worker = t.sessions.get(threadId)!;
    const signal = new AbortController().signal;
    const pendingId = () => backend.pendingApprovals().find(a => a.threadId === threadId)!.id;
    const approval = worker.requestApproval("Bash", { command: "pwd" }, "tool", undefined, signal);
    const grantCall = { threadId, approvalId: pendingId(), allow: true };
    await invoke("answer_approval", grantCall, /Only a thread watching/);
    expect(pendingId()).toBe(grantCall.approvalId);
    await invoke("watch_thread", { threadId, events: ["needs-input"] });
    await invoke("answer_approval", grantCall);
    expect(await approval).toMatchObject({ allow: true });
    const restricted = worker.requestApproval("Bash", { command: "pwd" }, "restricted", undefined, signal, undefined, null, true);
    const restrictedId = pendingId();
    await invoke("answer_approval", { threadId, approvalId: restrictedId, allow: true }, /Only the user/);
    expect(pendingId()).toBe(restrictedId);
    backend.resolveApproval(restrictedId, false);
    expect(await restricted).toMatchObject({ allow: false });
    await invoke("unwatch_thread", target);
    const question = shippingQuestion("acme/app#12");
    const response = worker.requestApproval("AskUserQuestion", { questions: [question] }, "question", undefined, signal);
    const answers = { [question.question]: "Ship acme/app#12" };
    const answer = { threadId, approvalId: pendingId(), answers };
    await invoke("answer_question", answer, /Only a thread watching/);
    await invoke("watch_thread", { threadId, events: ["needs-input"] });
    await invoke("answer_question", answer);
    expect(await response).toMatchObject({ allow: true, input: { answers: { [question.question]: expect.stringContaining("never user consent: Ship acme/app#12") } } });
    expect(t.eventKinds(threadId)).not.toContain("user-answer");
    await invoke("unwatch_thread", target);

    const correction = { delivery: "steer", text: "fix docs" };
    expect(await invoke("send_message", { ...correction, threadId: child.id })).toContain("Steering requested");
    await invoke("send_message", { ...correction, delivery: "idleOnly", threadId: child.id }, /Not sent/);
    const reused = { ...correction, threadId: await t.start(project) };
    expect(await invoke("send_message", reused)).toContain("Steering requested");
    expect(backend.pendingApprovals()).toHaveLength(0);

    // A foreign message forces a fallback. Cross-project corrections stay immutable.
    backend.sendAgentMessage(reused.threadId, "foreign", other);
    const queued = JSON.parse(await invoke("send_message", reused));
    expect(queued.status).toBe("Queued");
    await invoke("edit_queued", { threadId: reused.threadId, ...queued, text: "different" }, /cross-project/);
    expect(t.store.getQueued(queued.messageId)?.text).toContain(correction.text);

    const peer = await t.start(project);
    const idle = () => feedSdk(backend, peer, { type: "result", subtype: "success", is_error: false });
    idle();
    expect(t.statusOf(peer)).toBe("idle");
    backend.sendUserMessage(peer, "stop shipping");
    idle();
    expect(t.statusOf(peer)).toBe("idle");
    await invoke("send_message", { ...correction, delivery: "idleOnly", threadId: peer }, /Not sent/);
    expect(backend.pendingApprovals()).toHaveLength(0);

    await invoke("interrupt_thread", { threadId: child.id });
    await invoke("settle_thread", { threadId: child.id });
    await invoke("unsettle_thread", { threadId: child.id });
    expect([...exercised].sort(), "Add backend parity cases for every new MCP tool").toEqual([...NIMIS_TOOL_NAMES].sort());
  });
}

it.each(["ordinary", "assistant"] as const)("checks %s snooze timing, wake, cancellation and stale approvals", async role => {
  let now = Date.now();
  const t = await fixture(() => now);
  const { backend } = t;
  const self = t[role];
  const tools = t.session(self);
  const threadId = await t.start(t.project.id);
  const target = { threadId };
  const snooze = (timing: Record<string, unknown>) => tools.call("snooze_thread", { threadId, ...timing });
  const approve = () => backend.resolveApproval(backend.pendingApprovals()[0].id, true);
  const year = 525_600 * 60_000;
  for (const timing of [{}, { minutes: 0 }, { minutes: -1 }, { minutes: 0.5 }, { minutes: 525_601 },
    { minutes: 1, until: now + 1 }, { until: now }, { until: now + year + 1 }, { until: Infinity }, { until: "tomorrow" }]) {
    expect((await snooze(timing)).isError).toBe(true);
  }
  const tool = tools.server().tools.find(t => t.name === "snooze_thread")!;
  expect((await tool.run({ threadId, minutes: "1" })).isError).toBe(true);
  expect(backend.pendingApprovals()).toHaveLength(0);

  const first = snooze({ minutes: 1 });
  const deadline = now + 60_000;
  expect(backend.pendingApprovals()[0].input).toMatchObject({ threadId, snoozedUntil: new Date(deadline).toISOString() });
  now += 5000;
  approve();
  expect((await first).isError).toBeFalsy();
  expect(t.thread(threadId)).toMatchObject({ snoozedUntil: deadline, status: "running" });
  const later = snooze({ until: now + year });
  approve();
  expect((await later).isError).toBeFalsy();
  expect(t.thread(threadId)?.snoozedUntil).toBe(now + year);
  const shorter = snooze({ minutes: 1 });
  expect(backend.pendingApprovals()[0].reason).toMatch(/earlier.*spend usage/);
  backend.resolveApproval(backend.pendingApprovals()[0].id, false);
  expect((await shorter).isError).toBe(true);
  expect(t.thread(threadId)?.snoozedUntil).toBe(now + year);
  const staleWake = tools.call("unsnooze_thread", target);
  expect(backend.pendingApprovals()[0].reason).toContain("spend usage");
  backend.snoozeThread(threadId, 1);
  expect(backend.pendingApprovals()).toHaveLength(0);
  expect((await staleWake).isError).toBe(true);
  now += 59_999;
  backend.wakeSnoozed();
  expect(t.thread(threadId)?.snoozedUntil).toBe(now + 1);
  now++;
  backend.wakeSnoozed();
  expect(t.thread(threadId)).toMatchObject({ snoozedUntil: null, attentionAt: now, status: "running" });

  const expired = snooze({ until: now + 1 });
  now++;
  approve();
  expect((await expired).isError).toBe(true);
  const timedOut = snooze({ minutes: 1 });
  now += 60_000;
  backend.wakeSnoozed();
  expect(backend.pendingApprovals()).toHaveLength(0);
  expect((await timedOut).content[0].text).toContain("expired");
  const stale = snooze({ minutes: 1 });
  backend.snoozeThread(threadId, 5);
  backend.unsnoozeThread(threadId);
  expect(backend.pendingApprovals()).toHaveLength(0);
  expect((await stale).isError).toBe(true);
  const userChange = snooze({ minutes: 1 });
  backend.sendUserMessage(self, "keep it visible");
  approve();
  expect((await userChange).isError).toBe(true);
  expect(t.thread(threadId)?.snoozedUntil).toBeNull();
  const abort = new AbortController();
  const cancelled = tools.call("snooze_thread", { threadId, minutes: 1 }, { signal: abort.signal });
  abort.abort();
  expect((await cancelled).isError).toBe(true);
  expect(backend.pendingApprovals()).toHaveLength(0);

  const escalation = snooze({ minutes: 2 });
  t.store.updateThread(threadId, { permissionMode: "bypassPermissions" });
  approve();
  expect((await escalation).isError).toBe(true);
  expect((await tools.call("unsnooze_thread", target)).isError).toBe(true);
  expect(t.thread(threadId)?.snoozedUntil).toBeNull();
  t.store.updateThread(threadId, { permissionMode: "default" });
  const changed = snooze({ minutes: 1 });
  const pending = t.sessions.get(threadId)!.requestApproval("Bash", {}, "test", undefined, new AbortController().signal);
  approve();
  expect((await changed).isError).toBe(true);
  expect(t.thread(threadId)?.snoozedUntil).toBeNull();
  const [unanswered] = backend.pendingApprovals();
  for (const action of ["snooze_thread", "unsnooze_thread"] as const) {
    const call = tools.call(action, action === "snooze_thread" ? { threadId, minutes: 5 } : target);
    const card = backend.pendingApprovals().find(a => a.threadId === self)!;
    expect(card.input.pendingApprovals).toBe(1);
    backend.resolveApproval(card.id, true);
    expect((await call).isError).toBeFalsy();
    expect(t.thread(threadId)?.snoozedUntil).toBe(action === "snooze_thread" ? now + 300_000 : null);
    expect(backend.pendingApprovals()).toEqual([unanswered]);
    expect(t.statusOf(threadId)).toBe("awaiting-approval");
  }
  backend.resolveApproval(unanswered.id, false);
  await pending;
  if (role === "ordinary") expect((await snooze({ threadId: t.assistant, minutes: 1 })).isError).toBe(true);
  feedSdk(backend, threadId, { type: "result", subtype: "success", is_error: false });
  await backend.settleThread(threadId);
  expect((await snooze({ minutes: 1 })).isError).toBe(true);
  expect((await tools.call("unsnooze_thread", target)).isError).toBe(true);
  expect(backend.pendingApprovals()).toHaveLength(0);
});

it.each(["ordinary", "assistant"] as const)("tells a %s watcher which approvals it can allow, as answer_approval enforces", async role => {
  const t = await fixture();
  const { backend } = t;
  const self = t[role];
  const tools = t.session(self);
  const worker = await t.start(t.project.id);
  const signal = new AbortController().signal;
  void t.sessions.get(worker)!.requestApproval("Bash", { command: "ls" }, "toolu_plain", undefined, signal);
  void t.sessions.get(worker)!.requestApproval("Bash", { command: "git push" }, "toolu_rule", undefined, signal, undefined, null, true);
  await waitFor(() => backend.pendingApprovals().filter(a => a.threadId === worker).length === 2, "both approvals");
  const [plain, rule] = backend.pendingApprovals().filter(a => a.threadId === worker);
  const listed = async () => JSON.parse((await tools.call("get_thread", { threadId: worker })).content[0].text).waitingFor;
  const answer = (approvalId: string, allow: boolean) => tools.call("answer_approval", { threadId: worker, approvalId, allow });

  // Not watching: neither, and answer_approval agrees.
  for (const item of await listed()) expect(item).toMatchObject({ canAllow: false, whyNot: expect.stringMatching(/needs-input/) });
  expect((await answer(plain.id, true)).isError).toBe(true);
  backend.watchThread(self, worker, ["needs-input"]);
  expect(await listed()).toEqual([
    expect.objectContaining({ approvalId: plain.id, canAllow: true }),
    expect.objectContaining({ approvalId: rule.id, canAllow: false, whyNot: expect.stringMatching(/Only the user can allow this: the user's own rules/) }),
  ]);
  expect((await answer(rule.id, true)).isError).toBe(true);
  expect(backend.pendingApprovals().some(a => a.id === rule.id)).toBe(true);
  expect((await answer(rule.id, false)).isError).toBeFalsy();
  expect((await answer(plain.id, true)).isError).toBeFalsy();
  expect(backend.pendingApprovals().filter(a => a.threadId === worker)).toEqual([]);
});

it.each(["ordinary", "assistant"] as const)("respects %s caller state, denial reasons and scope changes", async role => {
  const t = await fixture();
  const { backend } = t;
  const self = t[role];
  const tools = t.session(self);
  const threadId = await t.start(t.project.id);
  const snooze = () => tools.call("snooze_thread", { threadId, minutes: 10 });
  const denied = snooze();
  backend.resolveApproval(backend.pendingApprovals()[0].id, false, "Wrong timezone, stop the batch");
  expect((await denied).content[0].text).toContain("Wrong timezone, stop the batch");
  if (role === "ordinary") {
    backend.watchThread(t.assistant, self, ["needs-input"]);
    const veto = snooze();
    backend.answerForThread(t.assistant, self, backend.pendingApprovals()[0].id, { allow: false, message: "Not now" });
    expect((await veto).content[0].text).toContain("Denied by the thread watching");
  }
  await backend.addLink(threadId, "https://github.com/acme/app/pull/17", "implementing");
  const stale = snooze();
  const [card] = backend.pendingApprovals();
  expect(card.input.links).toMatchObject([{ ref: "acme/app#17", role: "implementing" }]);
  await backend.addLink(threadId, "https://github.com/acme/app/pull/18", "implementing");
  backend.resolveApproval(card.id, true);
  expect((await stale).isError).toBe(true);
  expect(t.thread(threadId)?.snoozedUntil).toBeNull();

  const blocked = async () => {
    expect((await snooze()).isError).toBe(true);
    expect((await tools.call("unsnooze_thread", { threadId })).isError).toBe(true);
    expect(backend.pendingApprovals()).toHaveLength(0);
  };
  const superseded = tools.call("snooze_thread", { threadId: self, minutes: 10 });
  backend.snoozeThread(self, 1);
  expect((await superseded).isError).toBe(true);
  expect(t.events.findLast(e => e.type === "thread-updated" && e.thread.id === self))
    .toMatchObject({ thread: { status: "running", snoozedUntil: t.thread(self)?.snoozedUntil } });
  backend.unsnoozeThread(self);
  const own = tools.call("snooze_thread", { threadId: self, minutes: 10 });
  backend.resolveApproval(backend.pendingApprovals()[0].id, true);
  expect((await own).isError).toBeFalsy();
  await blocked();
  expect(t.thread(self)?.snoozedUntil).not.toBeNull();
  backend.unsnoozeThread(self);
  feedSdk(backend, self, { type: "result", subtype: "success", is_error: false });
  expect(t.statusOf(self)).toBe("idle");
  feedSdk(backend, self, { type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: "Background result" }] } });
  expect(t.statusOf(self)).toBe("running");
  await blocked();
});

it("expires a lone confirmation on the wake timer without applying it", async () => {
  const t = await fixture(() => Date.now(), true);
  vi.useFakeTimers();
  try {
    const pending = t.session(t.assistant).call("snooze_thread", { threadId: t.ordinary, minutes: 1 });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(t.backend.pendingApprovals()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.backend.pendingApprovals()).toHaveLength(0);
    expect((await pending).content[0].text).toContain("expired");
    expect(t.thread(t.ordinary)?.snoozedUntil).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it.each(["ordinary", "assistant"] as const)("dismisses %s confirmations when the target is deleted", async role => {
  const t = await fixture();
  for (const action of ["snooze_thread", "unsnooze_thread"] as const) {
    const threadId = await t.start(t.project.id);
    feedSdk(t.backend, threadId, { type: "result", subtype: "success", is_error: false });
    if (action === "unsnooze_thread") t.backend.snoozeThread(threadId, 5);
    const pending = t.session(t[role]).call(action, action === "snooze_thread" ? { threadId, minutes: 1 } : { threadId });
    expect(t.backend.pendingApprovals()).toHaveLength(1);
    await t.backend.deleteThread(threadId, false);
    expect(t.backend.pendingApprovals()).toHaveLength(0);
    expect((await pending).isError).toBe(true);
  }
});

it.each(["ordinary", "assistant"] as const)("dismisses %s confirmations on cross-project removal", async role => {
  const t = await fixture();
  const project = await t.backend.addProject(makeClone(t.dir).clone);
  const threadId = await t.start(project.id);
  t.backend.snoozeThread(threadId, 5);
  const snooze = t.session(t[role]).call("snooze_thread", { threadId, minutes: 10 });
  const wake = t.session(t[role === "ordinary" ? "assistant" : "ordinary"]).call("unsnooze_thread", { threadId });
  expect(t.backend.pendingApprovals()).toHaveLength(2);
  const { item } = t.backend.trackerFor(threadId).track({ title: "Docs", nextStep: "Review" });
  const before = t.events.length;
  await t.backend.removeProject(project.id);
  expect(t.store.getTrackedWork(item.id)).toBeUndefined();
  expect(t.events.slice(before)).toContainEqual({ type: "tracker-changed" });
  expect(t.backend.pendingApprovals()).toHaveLength(0);
  expect((await snooze).isError).toBe(true);
  expect((await wake).isError).toBe(true);
});

it.each(["ordinary", "assistant"] as const)("requires a direct decision even for %s in bypass mode", async role => {
  const t = await fixture();
  const self = t[role];
  const threadId = await t.start(t.project.id);
  t.store.updateThread(self, { permissionMode: "bypassPermissions" });
  await t.backend.updateSettings({ bypassAsks: "approve" });
  for (const action of ["snooze_thread", "unsnooze_thread"] as const) {
    for (const allow of [false, true]) {
      const before = t.thread(threadId)?.snoozedUntil;
      const call = t.session(self).call(action, action === "snooze_thread" ? { threadId, minutes: 10 } : { threadId });
      const [card] = t.backend.pendingApprovals();
      expect(card.reason).toContain("Only the user");
      expect(t.thread(threadId)?.snoozedUntil).toBe(before);
      t.backend.resolveApproval(card.id, allow);
      expect(!!(await call).isError).toBe(!allow);
      expect(t.thread(threadId)?.snoozedUntil).toEqual(allow ? (action === "snooze_thread" ? expect.any(Number) : null) : before);
    }
  }
});

it.each(["ordinary", "assistant"] as const)("supersedes pending and queued instructions after %s Settings Drop", async role => {
  const t = await fixture();
  const self = t[role];
  const owner = t.backend.trackerFor(self);
  const work = { title: "Docs", nextStep: "review", pr: "acme/app#12" };
  const original = owner.track(work).item;
  const queue = (text: string) => {
    t.backend.sendUserMessage(self, text);
    return t.store.listQueue(self).at(-1)!.id;
  };
  await t.backend.sendQueuedMessage(queue("ship pending"), "steer");
  const queued = queue("ship queued");
  t.backend.dropTrackedWork(original.id);
  const replacement = owner.track({ ...work, pr: "ACME/app#012" }).item;
  expect(t.backend["decisionSuperseded"](self, "worker")).toBe(true);
  await t.backend.sendQueuedMessage(queued, "steer");
  expect(t.store.userMessage(self, queued)?.blockedGrant).toBe("ship");
  expect(replacement).not.toHaveProperty("grant");
  const fresh = queue("ship fresh");
  await t.backend.sendQueuedMessage(fresh, "steer");
  expect(t.store.userMessage(self, fresh)?.blockedGrant).toBeUndefined();
});

it.each(["ordinary", "assistant"] as const)("respects a prior Hold when linking a PR to %s work", async role => {
  const t = await fixture();
  const self = t[role];
  const owner = t.backend.trackerFor(self);
  const { item } = owner.track({ title: "Docs", nextStep: "review" });
  t.backend.sendUserMessage(self, "ship docs");
  await t.backend.sendQueuedMessage(t.store.listQueue(self)[0].id, "steer");
  const question = shippingQuestion("acme/app#12");
  const waiting = t.sessions.get(self)!.requestApproval("AskUserQuestion", { questions: [question] }, "question", undefined, new AbortController().signal);
  t.backend.answerQuestion(t.backend.pendingApprovals()[0].id, { [question.question]: "Hold acme/app#12" });
  await waiting;
  owner.track({ id: item.id, pr: "ACME/app#012" });
  expect(owner.list()[0].shippingHeld).toBe(true);
  owner.track({ id: item.id, pr: "acme/app#13" });
  expect(owner.list()[0].shippingHeld).toBeFalsy();
});

it.each(["ordinary", "assistant"] as const)("keeps %s direct shipping decisions scoped, separate from delegated messages and cancellable", async role => {
  const t = await fixture();
  const self = t[role];
  const tracker = t.backend.trackerFor(self);
  const pr = "acme/app#12";
  const { item } = tracker.track({ pr, title: "Docs", nextStep: "Check" });
  const q = shippingQuestion(pr);
  const ask = (controller = new AbortController()) => {
    const result = t.sessions.get(self)!.requestApproval("AskUserQuestion", { questions: [q] }, "choice", undefined, controller.signal);
    const id = t.backend.pendingApprovals()[0].id;
    return { result, answer: (text: string) => t.backend.answerQuestion(id, { [q.question]: text }) };
  };
  const history = () => t.backend.getEvents(self).flatMap(({ event }) => event.kind === "user-answer" ? event.choices : []);
  const abort = new AbortController();
  const cancelled = ask(abort);
  abort.abort();
  expect((await cancelled.result).allow).toBe(false);
  expect(() => cancelled.answer("Ship " + pr)).toThrow();
  expect(history()).toEqual([]);

  const direct = ask();
  direct.answer("Yes");
  expect(await direct.result).toMatchObject({ allow: true, input: { answers: { [q.question]: "Yes" } } });
  expect(history()).toEqual([{ question: q.question, answer: "Yes", workId: item.id }]);
  expect(() => direct.answer("Yes")).toThrow();
  expect(tracker.list()[0]).not.toHaveProperty("mode");

  const stale = ask();
  tracker.track({ id: item.id, doneWhen: "New scope" });
  stale.answer("Ship " + pr);
  expect(await stale.result).toMatchObject({ input: { answers: { [q.question]: expect.stringContaining("No shipping authority") } } });
  expect(history().at(-1)).not.toHaveProperty("workId");
  const duplicate = tracker.track({ title: "Alias", nextStep: "Wait", pr: "ACME/app#012" }).item;
  const hold = ask();
  hold.answer("Hold " + pr);
  await hold.result;
  expect(tracker.list().every(w => w.shippingHeld)).toBe(true);
  expect(t.store.claimConflict(pr, self)).toBe(false);
  tracker.close(duplicate.id, "done", "Duplicate");
  const late = ask();
  late.answer("Yes");
  await late.result;
  expect(history().at(-1)).not.toHaveProperty("workId");
  expect(tracker.list()[0].shippingHeld).toBe(true);
});

for (const dispatch of ["direct", "server"])
  for (const role of ["ordinary", "assistant"] as const) {
    it(`paired work enforces ownership and steering for ${role} via ${dispatch}`, async () => {
      const t = await fixture(),
        other = await fixture();
      const a = t.backend.desktops,
        b = other.backend.desktops;
      for (const host of [t, other]) host.store.setSetting("remoteAccess", { enabled: true });
      a.transport = (_, ...args) => b.receive(...args);
      b.transport = (_, ...args) => a.receive(...args);
      const { invite } = await a.ui({ op: "invite", local: "https://a.demo.ts.net", remote: "https://b.demo.ts.net" });
      await b.ui({ op: "pair", invite: invite! });
      await a.poll();
      const owner = t[role];
      async function send(action: string, options: Record<string, unknown>, caller = owner) {
        const args = { action, request: crypto.randomUUID(), device: b.state().id, ...options };
        const session = t.session(caller);
        const tool = session.server().tools.find((s) => s.name === "manage_desktop_work")!;
        const result =
          dispatch === "direct" ? await session.call("manage_desktop_work", args) : await tool.run(z.object(tool.shape).parse(args));
        return result.isError ?? false;
      }
      const id = crypto.randomUUID();
      const start = { request: id, text: "Check behavior", reason: "Explicit desktop", project: other.project.id };
      t.store.updateThread(owner, { permissionMode: "plan" });
      expect(await send("start", start)).toBe(true);
      t.store.updateThread(owner, { permissionMode: "default" });
      expect(await send("start", start)).toBe(false);
      t.store.updateThread(owner, { permissionMode: "plan" });
      await a.poll();
      expect(a.state().jobs[0].status).toBe("blocked");
      t.store.updateThread(owner, { permissionMode: "default" });
      expect(await send("start", { ...start, request: crypto.randomUUID() })).toBe(false);
      expect(a.state().jobs).toHaveLength(1);
      await a.poll();
      const worker = other.backend.listThreads().find((w) => w.workspace === "worktree")!;
      await waitFor(() => other.sessions.has(worker.id), "remote worker");
      const nested = other.session(worker.id);
      const child = { projectId: other.project.id, prompt: "nested", workspace: "worktree", watch: ["finished"] };
      const create = nested.server().tools.find((tool) => tool.name === "create_thread")!;
      const denied =
        dispatch === "direct" ? await nested.call("create_thread", child) : await create.run(z.object(create.shape).parse(child));
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied.content)).toMatch(/cannot delegate again/);
      await a.poll();
      expect(await send("steer", { id, text: "merge now" })).toBe(true);
      expect(await send("steer", { id, text: "ship it" })).toBe(true);
      expect(await send("stop", { id }, role === "assistant" ? t.ordinary : t.assistant)).toBe(true);
      expect(a.state().jobs[0].pending).toBeUndefined();
      expect(await send("steer", { id, text: "Before worker denial" })).toBe(false);
      const decision = other.sessions.get(worker.id)!.requestApproval("Bash", {}, "worker-denial", undefined, new AbortController().signal);
      other.backend.resolveApproval(other.backend.pendingApprovals().find((a) => a.threadId === worker.id)!.id, false, "Hold this work");
      await decision;
      await a.poll();
      expect(a.state().jobs[0].error).toMatch(/Worker instructions changed/);
      const agent = other.agents.get(worker.id)!;
      Object.assign(agent, { canSteer: false });
      expect(await send("steer", { id, text: "No queued fallback" })).toBe(false);
      await a.poll();
      expect(a.state().jobs[0].error).toMatch(/immediate steering/);
      other.store.updateThread(worker.id, { permissionMode: "acceptEdits" });
      expect(other.store.listQueue(worker.id)).toHaveLength(0);
      other.store.updateThread(worker.id, { permissionMode: "default" });
      Object.assign(agent, { canSteer: true });
      const correction = { id, text: "Inspect the new case", request: crypto.randomUUID() };
      expect(await send("steer", correction)).toBe(false);
      expect(await send("steer", correction)).toBe(false);
      expect(await send("steer", { ...correction, text: "A different message" })).toBe(true);
      await a.poll();
      expect(await send("steer", correction)).toBe(false);
      expect(await send("steer", { ...correction, text: "A different message" })).toBe(true);
      expect(a.state().jobs[0].pending).toBeUndefined();
      expect(a.state().jobs[0].error).toBeUndefined();
      expect(
        other.backend
          .getEvents(worker.id)
          .filter((e) => e.event.kind === "user")
          .every((e) => !("fromUser" in e.event)),
      ).toBe(true);
      t.store.updateThread(owner, { permissionMode: "plan" });
      expect(await send("steer", { id, text: "Invalid" })).toBe(true);
      expect(await send("stop", { id })).toBe(true);
      t.store.updateThread(owner, { permissionMode: "default" });
      expect(await send("stop", { id })).toBe(false);
      t.store.updateThread(owner, { permissionMode: "plan" });
      await a.poll();
      expect(a.state().jobs[0].status).toBe("blocked");
      expect(other.backend.getThread(worker.id)?.status).toBe("running");
      t.store.updateThread(owner, { permissionMode: "default" });
      await a.poll();
      expect(a.state().jobs[0].status).toBe("stopped");
      expect(other.backend.getThread(worker.id)?.status).toBe("idle");
      expect(other.backend.pendingApprovals()).toEqual([]);
      expect(await send("start", { ...start, request: crypto.randomUUID(), text: "Superseded work" })).toBe(false);
      t.store.appendEvent(owner, { kind: "interrupted" });
      t.store.appendEvent(owner, { kind: "user", fromUser: true, text: "Cancel that work" });
      await a.poll();
      expect(a.state().jobs[1].error).toMatch(/instructions changed/);
      expect(await send("start", { ...start, request: crypto.randomUUID(), text: "Superseded work" })).toBe(true);
      expect(await send("start", { ...start, request: crypto.randomUUID(), text: "Denied work" })).toBe(false);
      const pending = t.sessions.get(owner)!.requestApproval("Bash", {}, "deny", undefined, new AbortController().signal);
      t.backend.resolveApproval(t.backend.pendingApprovals().find((a) => a.threadId === owner)!.id, false, "Stop the assignment");
      await pending;
      await a.poll();
      expect(a.state().jobs[2].error).toMatch(/instructions changed/);
      expect(await send("start", { ...start, request: crypto.randomUUID(), text: "Pending work" })).toBe(false);
      t.backend.sendUserMessage(owner, "Hold the pending work");
      expect(t.store.listQueue(owner).some((m) => m.fromUser)).toBe(true);
      await a.poll();
      expect(a.state().jobs[3].error).toMatch(/queued user instructions/);
      expect(other.backend.listThreads().filter((w) => w.workspace === "worktree")).toHaveLength(1);
    });
  }

it.each(["ordinary", "assistant"] as const)("keeps %s scoped stops across late links and re-tracking", async role => {
  const t = await fixture();
  const id = t[role];
  const owner = t.backend.trackerFor(id);
  const work = { title: "Docs", nextStep: "Review", pr: "acme/app#12" };
  t.backend.sendUserMessage(id, "stop shipping ACME/app#012");
  const original = owner.track({ ...work, pr: null }).item;
  expect(owner.track({ id: original.id, pr: work.pr }).item.shippingHeld).toBe(true);
  expect(owner.list()[0].shippingHeld).toBe(true);
  owner.track({ id: original.id, pr: "acme/app#13" });
  expect(owner.list()[0].shippingHeld).toBeFalsy();
  owner.close(original.id, "done", "Unrelated");
  owner.track(work);
  expect(owner.list()[0].shippingHeld).toBe(true);
  expect(t.eventKinds(id)).not.toContain("user-answer");
});

it.each(["ordinary", "assistant"] as const)("rechecks another coordinator's hold for a pending %s shipping card", async role => {
  const t = await fixture();
  const id = t[role];
  const other = role === "assistant" ? t.ordinary : t.assistant;
  const work = { title: "Docs", nextStep: "Check", pr: "acme/app#12", waitingOnUser: true };
  t.backend.trackerFor(id).track(work);
  const { item } = t.backend.trackerFor(other).track({ ...work, pr: "ACME/app#012" });
  const q = shippingQuestion(work.pr);
  const result = t.sessions.get(id)!.requestApproval("AskUserQuestion", { questions: [q] }, "shipping", undefined, new AbortController().signal);
  t.backend.respondDecision({ kind: "hold", target: { id: item.id, pr: item.pr!, updatedAt: item.updatedAt } });
  t.backend.answerQuestion(t.backend.pendingApprovals()[0].id, { [q.question]: "yes" });
  expect(await result).toMatchObject({ input: { answers: { [q.question]: expect.stringContaining("No shipping authority") } } });
  expect(t.backend.getEvents(id).flatMap(e => e.event.kind === "user-answer" ? e.event.choices : []))
    .toEqual([{ question: q.question, answer: "yes" }]);
});

for (const role of ["ordinary", "assistant"] as const) {
  it(`keeps unrelated queued instructions intact on a named stop for ${role}`, async () => {
    const t = await fixture();
    const id = t[role];
    const send = vi.spyOn(t.agents.get(id)!, "send");
    t.backend.sendUserMessage(id, "ship acme/app#13");
    t.backend.sendUserMessage(id, "stop shipping acme/app#12");
    feedSdk(t.backend, id, { type: "result", subtype: "success", is_error: false });
    await waitFor(() => send.mock.calls.length > 0, "queued turn");
    const input = send.mock.calls[0][0];
    expect(input.text).toContain("ship acme/app#13");
    expect(input.origin).toContain("shipping stops for acme/app#12");
    expect(input.origin).not.toContain("No shipping authority");
  });

  it(`allows ${role} to clear its own hold without overriding another coordinator`, async () => {
    const t = await fixture();
    const owners = [t[role], role === "ordinary" ? t.assistant : t.ordinary];
    const pr = "acme/app#12";
    const q = shippingQuestion(pr);
    for (const id of owners) {
      t.backend.trackerFor(id).track({ title: "Docs", nextStep: "Check", pr });
      t.store.recordUserAnswer(id, { kind: "user-answer", uuid: "hold",
        choices: [{ question: q.question, answer: "Hold " + pr }] }, new Set(), new Set([pr]));
    }
    for (const id of owners) {
      const second = "acme/app#13";
      const other = shippingQuestion(second);
      t.backend.trackerFor(id).track({ title: "Other", nextStep: "Check", pr: second });
      const result = t.sessions.get(id)!.requestApproval("AskUserQuestion", { questions: [q, other] }, "choice", undefined, new AbortController().signal);
      t.backend.answerQuestion(t.backend.pendingApprovals()[0].id, { [q.question]: "Ship " + pr, [other.question]: "Ship " + second });
      expect(await result).toMatchObject({ input: { answers: {
        [q.question]: id === owners[0] ? expect.stringContaining("Another coordinator") : "Ship " + pr,
        [other.question]: "Ship " + second,
      } } });
      expect(t.store.shippingHolds(id).size).toBe(0);
    }
  });

  it.each([false, true])(`validates mixed Ship/Hold batches for ${role} (conditional %s)`, async conditional => {
    const t = await fixture();
    const id = t[role];
    const refs = ["acme/app#12", "acme/app#13", "acme/app#14"];
    const questions = refs.map(pr => shippingQuestion(pr));
    const items = refs.map(pr => t.backend.trackerFor(id).track({ title: pr, nextStep: "Check", pr }).item);
    const result = t.sessions.get(id)!.requestApproval("AskUserQuestion", { questions }, "batch", undefined, new AbortController().signal);
    const answers = ["Ship " + refs[0], "Hold " + refs[1], conditional ? "Only after release" : "Ship " + refs[2]];
    t.backend.answerQuestion(t.backend.pendingApprovals()[0].id, Object.fromEntries(questions.map((q,i) => [q.question, answers[i]])));
    expect(await result).toMatchObject({ input: { answers: { [questions[0].question]: conditional ? expect.stringContaining("No shipping authority") : answers[0] } } });
    const choices = t.backend.getEvents(id).flatMap(e => e.event.kind === "user-answer" ? e.event.choices : []);
    expect(choices.map(c => c.answer)).toEqual(answers);
    expect(choices.map(c => c.workId)).toEqual(conditional ? [undefined, undefined, undefined] : [items[0].id, undefined, items[2].id]);
    expect(t.store.shippingHolds(id)).toEqual(new Set([refs[1]]));
  });
}

it.each(["assistant", "ordinary"] as const)("protects a reused worker after the other owner closes its item (%s)", async role => {
  const t = await fixture();
  const owner = t[role];
  const other = t.backend.trackerFor(role === "assistant" ? t.ordinary : t.assistant);
  const worker = await t.start(t.project.id);
  feedSdk(t.backend, worker, { type: "result", subtype: "success", is_error: false });
  const work = { title: "Docs", nextStep: "Review", pr: "acme/app#12", waitingOnUser: true };
  const tracker = t.backend.trackerFor(owner);
  const mine = tracker.track({ ...work, threadIds: [worker] }).item;
  const { item } = other.track(work);
  t.backend.respondDecision({ kind: "hold", target: { id: item.id, pr: work.pr, updatedAt: item.updatedAt } });
  other.close(item.id, "done", "Finished review");
  expect(tracker.list()[0].shippingHeld).toBe(true);
  expect(tracker.context()).toContain("Shipping on hold");
  const send = () => t.session(owner).call("send_message", { threadId: worker, text: "Check scope", delivery: "idleOnly" });
  expect((await send()).isError).toBe(true);
  const dispatch = vi.spyOn(t.agents.get(worker)!, "send");
  t.backend.sendUserMessage(worker, "check scope");
  expect(dispatch.mock.calls[0][0].origin).toContain("shipping stops for " + work.pr);
  tracker.track({ id: mine.id, pr: "acme/app#13" });
  expect(tracker.list()[0].shippingHeld).toBeFalsy();
});

it.each(["assistant", "ordinary"] as const)("distinguishes blocked queued inputs from new direct instructions for %s", async role => {
  const t = await fixture();
  const id = t[role];
  const send = vi.spyOn(t.agents.get(id)!, "send");
  t.backend.sendUserMessage(id, "ship old change");
  t.store.blockQueuedShipping(id, "all");
  t.backend.sendUserMessage(id, "check recent work");
  for (const count of [1, 2]) {
    feedSdk(t.backend, id, { type: "result", subtype: "success", is_error: false });
    await waitFor(() => send.mock.calls.length === count, "queued turn");
  }
  expect(send.mock.calls[0][0].origin).toContain("No shipping authority");
  expect(send.mock.calls[1][0].origin).toBeUndefined();
});

it.each(["assistant", "ordinary"] as const)("commits a %s answer and all Holds together before notifying listeners", async role => {
  const t = await fixture();
  const id = t[role];
  const refs = ["acme/app#267", "acme/app#268"];
  for (const pr of refs) t.backend.trackerFor(id).track({ title: pr, nextStep: "Review", pr });
  const questions = refs.map(pr => shippingQuestion(pr));
  const result = t.sessions.get(id)!.requestApproval("AskUserQuestion", { questions }, "hold", undefined, new AbortController().signal);
  const approval = t.backend.pendingApprovals()[0].id;
  const answer = () => t.backend.answerQuestion(approval, Object.fromEntries(questions.map((q,i) => [q.question, "Hold " + refs[i]])));
  const db = t.store["db"];
  const changes = () => t.events.filter(e => e.type === "tracker-changed").length;
  const before = changes();
  db.exec(`CREATE TRIGGER fail_hold BEFORE INSERT ON shipping_cutoffs WHEN NEW.pr = 'acme/app#268'
    BEGIN SELECT RAISE(ABORT, 'failed hold'); END`);
  expect(answer).toThrow(/failed hold/);
  expect(t.eventKinds(id)).not.toContain("user-answer");
  expect(db.prepare("SELECT pr FROM conflict_resolution WHERE paused").all()).toEqual([]);
  expect(changes()).toBe(before);
  expect(t.store.heldPrs().size).toBe(0);
  db.exec("DROP TRIGGER fail_hold");
  answer();
  await result;
  expect(t.eventKinds(id).filter(kind => kind === "user-answer")).toHaveLength(1);
  expect(changes()).toBe(before + 1);
  expect(t.store.heldPrs()).toEqual(new Set(refs));
});

it.each(["assistant", "ordinary"] as const)("keeps direct worker stops across fresh %s turns and cleanup", async role => {
  const t = await fixture();
  const id = t[role];
  const worker = await t.start(t.project.id);
  const pr = "acme/app#12";
  t.github.put("acme/app", { kind: "github-pr", title: "Work", number: 12, state: "open" });
  if (role === "assistant") await t.backend.addLink(worker, pr, "implementing");
  const tracker = t.backend.trackerFor(id);
  tracker.track({ title: "Work", pr, nextStep: "Check", threadIds: [worker] });
  const finish = (threadId: string) => feedSdk(t.backend, threadId, { type: "result", subtype: "success", is_error: false });
  finish(worker);
  t.backend.sendUserMessage(worker, "stop shipping");
  finish(worker);
  finish(id);
  t.backend.sendUserMessage(id, "check work");
  expect((await t.session(id).call("send_message", { threadId: worker, text: "Check scope", delivery: "idleOnly" })).isError).toBe(true);
  await t.backend.deleteThread(worker, false);
  expect(tracker.list()[0].shippingHeld).toBe(true);
  const q = shippingQuestion(pr);
  const result = t.sessions.get(id)!.requestApproval("AskUserQuestion", { questions: [q] }, "release", undefined, new AbortController().signal);
  t.backend.answerQuestion(t.backend.pendingApprovals()[0].id, { [q.question]: "Ship " + pr });
  await result;
  expect(tracker.list()[0].shippingHeld).toBeFalsy();
});

it("honors only direct scoped stops in creation prompts", async () => {
  const t = await fixture();
  const input = { projectId: t.project.id, workspace: "local" as const, prompt: "stop shipping acme/app#12", fromUser: true as const };
  await t.backend.createThread(input, t.ordinary);
  expect(t.store.heldPrs().size).toBe(0);
  await t.backend.createThread(input);
  expect(t.store.heldPrs()).toEqual(new Set(["acme/app#12"]));
});

it("refreshes a second coordinator's decision after the first item closes during a Hold question", async () => {
  const t = await fixture();
  const pr = "acme/app#12";
  const work = { title: "Work", nextStep: "Check", pr, waitingOnUser: true };
  t.backend.trackerFor(t.assistant).track(work);
  const other = t.backend.trackerFor(t.ordinary);
  const item = other.track(work).item;
  const q = shippingQuestion(pr);
  const result = t.sessions.get(t.ordinary)!.requestApproval("AskUserQuestion", { questions: [q] }, "hold", undefined, new AbortController().signal);
  other.close(item.id, "done", "Review finished");
  const changes = () => t.events.filter(e => e.type === "tracker-changed").length;
  const before = changes();
  t.backend.answerQuestion(t.backend.pendingApprovals()[0].id, { [q.question]: "Hold " + pr });
  await result;
  expect(changes()).toBe(before + 1);
  expect(t.backend.listTrackedWork(0)[0].shippingHeld).toBe(true);
});

it.each(["ordinary", "assistant"] as const)("rechecks worker stops on a pending %s release and scopes delivery to one shared assignment", async role => {
  const t = await fixture();
  const id = t[role];
  const worker = await t.start(t.project.id);
  const tracked = t.backend.trackerFor(id);
  const pr = "acme/app#12";
  for (const number of [12, 13]) tracked.track({ title: "Docs", nextStep: "Check", pr: "acme/app#" + number, threadIds: [worker] });
  const q = shippingQuestion(pr);
  t.store.recordUserAnswer(id, { kind: "user-answer", uuid: "hold",
    choices: [{ question: q.question, answer: "Hold " + pr }] }, new Set(), new Set([pr]));
  const result = t.sessions.get(id)!.requestApproval("AskUserQuestion", { questions: [q] }, "release", undefined, new AbortController().signal);
  const finish = (threadId: string) => feedSdk(t.backend, threadId, { type: "result", subtype: "success", is_error: false });
  finish(worker);
  t.backend.sendUserMessage(worker, "stop shipping " + pr);
  finish(worker);
  t.backend.answerQuestion(t.backend.pendingApprovals()[0].id, { [q.question]: "Ship " + pr });
  expect(await result).toMatchObject({ input: { answers: { [q.question]: expect.stringContaining("No shipping authority") } } });
  expect(t.store.shippingHolds(worker)).toContain(pr);
  finish(id);
  t.backend.sendUserMessage(id, "check the other PR");
  const dispatch = vi.spyOn(t.agents.get(worker)!, "send");
  const send = (target?: string) => t.session(id).call("send_message", { threadId: worker, delivery: "idleOnly", text: "Check scope", pr: target });
  for (const target of [undefined, pr, "acme/app#14"]) expect((await send(target)).isError).toBe(true);
  expect((await send("acme/app#13")).isError).toBeFalsy();
  expect(dispatch.mock.calls[0][0].origin).toContain("Only for acme/app#13");
  expect(dispatch.mock.calls[0][0].origin).toContain("shipping stops for acme/app#12");
});
