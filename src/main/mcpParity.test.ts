import { MAX_PREFERENCES } from "@shared/assistantPreferences";
import { legacyPair } from "../test/legacyPair";
import { PROVIDERS } from "@shared/providers";
import { DEFAULT_WORKER_MODELS } from "@shared/workerModels";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ASSISTANT_INSTRUCTIONS } from "@shared/assistantPreset";
import { NO_PROJECT, type Thread } from "@shared/types";
// Every registered tool needs a real invocation below. There is no role allowlist or snapshot.
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { sessionPrompt, type RunnerHooks } from "./runner";
import { withhold, insertPrivate, commit, githubRemotes, makeClone, tempDir, makeProject, waitFor, legacyPrivateAssistant } from "../test/helpers";
import { feedSdk } from "../test/sdkEvents";
import { slugify } from "./git";
import { FakeRunner } from "../sandbox/fakeRunner";
import { parseForm } from "@shared/elicitation";
import { NIMIS_TOOL_NAMES, type NimisToolName } from "./mcp";

async function fixture(now?: () => number, installedProviders = false, relauncher?: import("./backend").AppRelauncher) {
  const agents = new Map<string, FakeRunner>();
  const sessions = new Map<string, RunnerHooks>();
  const wake = vi.fn(async () => "started" as const);
  const fetch = vi.fn(async () => new Response("ok"));
  const t = await makeProject({
    backend: { fetch, wake, now, relauncher, snoozeTimer: false, scheduleTimer: false, findAgent: installedProviders ? id => "/fake/" + id : undefined },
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
    const { id } = await backend.createThread({ projectId, prompt: "hello", workspace: "local", permissionMode: "auto" });
    await waitFor(() => sessions.has(id), "session ready");
    return id;
  };
  const assistant = await backend.createAssistant({ permissionMode: "auto" });
  const ordinary = await start(project.id);
  backend.sendMessage(assistant.id, "hello");
  await waitFor(() => sessions.has(assistant.id), "assistant session ready");
  /** Has `owner` follow `pr` through `worker` (a new one by default): the worker implements it and the owner watches it. */
  const assign = async (owner: string, pr: string, worker?: string) => {
    worker ??= await start(project.id);
    const [, repo, number] = /^(.+)#(\d+)$/.exec(pr)!;
    await backend.addLink(worker, `https://github.com/${repo}/pull/${number}`, "implementing");
    backend.watchThread(owner, worker, ["finished", "pr"]);
    return worker;
  };
  return { ...t, assistant: assistant.id, ordinary, home: assistant.projectId, start, assign, fetch, wake, sessions, agents, session: (id: string) => sessions.get(id)!.nimis };
}

it("preserves unrelated pending reviews when a bypass proposal applies", async () => {
  const t = await fixture();
  const second = await t.backend.createAssistant({ profile: { name: "Second", instructions: "" } });
  t.store.updateThread(t.ordinary, { permissionMode: "bypassPermissions" });
  const change = { action: "add", text: "Brief" };
  const pending = t.session(t.assistant).call("propose_assistant_settings", { primaryId: t.assistant, change });
  const [{ id }] = t.backend.pendingApprovals();
  t.backend.reviewAssistantSettings(id);
  const result = await t.session(t.ordinary).call("propose_assistant_settings", { primaryId: second.id, change });
  expect(result.isError).toBeFalsy();
  await t.backend.approveAssistantSettings(id, "Reviewed");
  expect((await pending).isError).toBeFalsy();
  expect(t.backend.getAssistantPreferences(t.home).items).toEqual(["Reviewed"]);
  expect(t.backend.getAssistantPreferences(second.projectId).items).toEqual(["Brief"]);
});

it("uses saved instructions when resuming or starting a session and leaves the live runner alone", async () => {
  const t = await fixture();
  const { backend, assistant, home } = t;
  const memory = backend.getAssistantMemory(home);
  backend.changeAssistantMemory(memory.version, { action: "automaticSaving", enabled: false, expectedOwner: memory.owner }, home);
  const sessions = () => t.runnerThreads.filter(thread => thread.id === assistant);
  const finish = () => feedSdk(backend, assistant, { type: "result", subtype: "success", is_error: false });
  const save = async (text: string) => {
    const result = t.session(t.ordinary).call("propose_assistant_settings", {
      primaryId: assistant, change: { action: "instructions", text },
    });
    const [{ id }] = backend.pendingApprovals();
    backend.reviewAssistantSettings(id);
    backend.approveAssistantSettings(id, text);
    expect((await result).isError).toBeFalsy();
  };
  t.store.updateThread(assistant, { sessionId: "original" });
  await save("First revision");
  finish();
  backend.sendMessage(assistant, "continue");
  expect(sessions()).toHaveLength(1);
  expect(sessionPrompt(sessions()[0])).not.toContain("First revision");
  expect(t.eventKinds(assistant)).not.toContain("new-session");
  finish();
  await backend.manageAssistant(assistant, "disable");
  await backend.manageAssistant(assistant, "enable");
  backend.sendMessage(assistant, "resume");
  expect(sessions()).toHaveLength(2);
  expect(sessions()[1].sessionId).toBe("original");
  expect(sessionPrompt(sessions()[1])).toContain("First revision");
  finish();
  await save("Second revision");
  await backend.startNewSession(assistant);
  expect(sessions()).toHaveLength(3);
  expect(sessions()[2].sessionId).toBeNull();
  expect(sessionPrompt(sessions()[2])).toContain("Second revision");
  expect(t.eventKinds(assistant).filter(kind => kind === "new-session")).toHaveLength(1);
});

const slots = ["request_slot", "release_slot", "list_slots", "prioritize_slot"];

it("offers the entire registry with identical schemas and safety hints for equivalent scope", async () => {
  const t = await fixture();
  const describe = (id: string) => t.session(id).server().tools.map(({ shape, run, ...metadata }) => {
    expect(run).toBeTypeOf("function");
    return { ...metadata, schema: z.toJSONSchema(z.object(shape)) };
  });
  for (const buildSlots of [null, 1]) {
    await t.backend.updateSettings({ buildSlots });
    const ordinary = describe(t.ordinary);
    expect(describe(t.assistant)).toEqual(ordinary);
    expect(ordinary.map(tool => tool.name).sort()).toEqual(NIMIS_TOOL_NAMES.filter(name => !slots.includes(name) || buildSlots !== null).sort());
  }
});

it.each(["ordinary", "assistant"] as const)("preserves provider prompts for shared changes by %s", async role => {
  const t = await fixture();
  const self = t[role];
  const hooks = t.sessions.get(self)!;
  const signal = new AbortController().signal;
  const ask = (name: string, args = {}, userOnly = false, safety: "check" | null = null, reason?: string) =>
    hooks.requestApproval("mcp__nimis__" + name, args, "call", reason, signal, undefined, safety, userOnly);
  async function prompted(call: ReturnType<typeof ask>) {
    const [card] = t.backend.pendingApprovals();
    expect(card).toBeDefined();
    t.backend.resolveApproval(card.id, false);
    expect(await call).toMatchObject({ allow: false });
  }
  const args = { threadId: await t.start(t.project.id), minutes: 5 };
  // A requested snooze or wake needs no Nimis card, so the provider's own prompt stays in place.
  await prompted(ask("snooze_thread", args));
  await prompted(ask("unsnooze_thread", args));
  const change = await hooks.nimis.call("snooze_thread", args);
  expect(change.isError, JSON.stringify(change.content)).toBeFalsy();
  expect(t.backend.pendingApprovals()).toHaveLength(0);
  expect(t.thread(args.threadId)?.snoozedUntil).toEqual(expect.any(Number));
  // The backend applies a requested change in the call itself, with nothing left to approve.
  t.backend.unsnoozeThread(args.threadId);
  t.backend.changeSnooze(self, args.threadId, { minutes: 5 });
  expect(t.thread(args.threadId)?.snoozedUntil).toEqual(expect.any(Number));
  expect(t.backend.pendingApprovals()).toHaveLength(0);
  t.backend.unsnoozeThread(args.threadId);
  await prompted(ask("propose_assistant_settings"));
  await prompted(ask("propose_assistant_settings", {}, true));
  await prompted(ask("propose_worker_role"));
  await prompted(ask("propose_worker_role", {}, true));
  await prompted(ask("snooze_thread", args, true));
  await prompted(ask("snooze_thread", args, false, "check"));
  await prompted(ask("snooze_thread", args, false, null, "provider warning"));
  // No Nimis card for any requested schedule, so the provider's own prompt always applies.
  for (const name of ["create_schedule", "update_schedule"]) {
    for (const projectId of [t.home, t.project.id, NO_PROJECT]) await prompted(ask(name, { input: { projectId } }));
  }
  await prompted(ask("run_schedule_now"));
  await t.backend.updateSettings({ buildSlots: 1 });
  const { slotId } = await t.backend.requestSlot(args.threadId, "build", null, signal);
  await prompted(ask("release_slot", { slotId }));
  await prompted(ask("prioritize_slot", { slotId }));
  t.backend.slots.release(args.threadId, slotId);
  const { slotId: own } = await t.backend.requestSlot(self, "test", null, signal);
  await prompted(ask("release_slot", { slotId: own }));

  await prompted(hooks.requestApproval("mcp__nimis__snooze_thread", args, "call", undefined, signal, "helper"));
  await prompted(ask("snooze_thread", args));
  await prompted(ask("unsnooze_thread", args));
  // Like any ordinary tool prompt, a watching coordinator may answer it from the user's instructions.
  if (role === "ordinary") {
    t.backend.watchThread(t.assistant, self, ["needs-input"]);
    const asked = ask("snooze_thread", args);
    const [card] = t.backend.pendingApprovals();
    t.backend.answerForThread(t.assistant, self, card.id, { allow: true });
    expect(await asked).toMatchObject({ allow: true });
    t.backend.unwatchThread(t.assistant, self);
  }
  t.store.updateThread(self, { permissionMode: "plan" });
  await prompted(ask("snooze_thread", args));
  // Only ordinary main-agent calls. An explicit ask or safety check wins in Plan too.
  const outcome = { title: "Export", text: "CSV.", choices: ["Add CSV"] };
  const routine = async (name: NimisToolName, input = {}) => {
    const pending = ask(name, input);
    expect(t.backend.pendingApprovals(), name).toEqual([]);
    expect(await pending).toEqual({ allow: true, input });
  };
  await routine("share_outcome", outcome);
  await routine("suggest_work", { project: t.project.id, title: "Review", why: "New code", prompt: "Review it" });
  await routine("edit_checklist", { add: ["Review"] });
  await routine("rename_thread", { title: "Review" });
  await routine("rename_thread", { threadId: self, title: "Review" });
  await routine("current_thread");
  await routine("list_threads");
  await routine("get_thread", { threadId: args.threadId });
  await routine("list_tasks", { threadId: args.threadId });
  await routine("list_checklist");
  await routine("list_dashboard");
  await prompted(ask("rename_thread", { threadId: args.threadId, title: "Other" }));
  await prompted(ask("rename_thread", { title: " " }));
  await prompted(ask("share_outcome", outcome, true));
  await prompted(ask("share_outcome", outcome, false, "check"));
  for (const tool of ["watch_thread", "unwatch_thread"] as const) {
    await routine(tool, { checks: "main" });
    await prompted(ask(tool, { threadId: args.threadId }));
    for (const extra of [{ threadId: args.threadId }, { events: ["pr-ci"] }, { followPr: "acme/app#7" },
      { verbosePr: "acme/app#7" }, { userRequested: true }, { continueOnPass: false }, { maxTurns: 1 }])
      await prompted(ask(tool, { checks: "main", ...extra }));
  }
  for (const name of ["create_thread", "complete_worker", "answer_approval", "answer_question", "manage_thread", "change_settings",
    "mark_ready", "notify_user", "send_message", "create_schedule", "propose_assistant_settings", "link", "settle_thread"])
    await prompted(ask(name, { threadId: self, userRequested: true }));
  for (const name of ["Write", "Edit", "Bash", "mcp__other__share_outcome", "mcp__nimis__share_outcome_extra"])
    await prompted(hooks.requestApproval(name, outcome, "call", undefined, signal));
});

const creation = { primaryId: null, change: { action: "create", name: "Suggested", preset: "coding", instructions: "Extra" } };

it("refuses model substitution and previews an explicitly enabled Codex default", async () => {
  const { backend, store, session, ordinary, dir } = await fixture();
  await backend.updateSettings({ providers: ["codex"] });
  for (const value of [undefined, null]) {
    if (value === null) store.setSetting("defaultModel", null);
    expect(store.readSetting("defaultModel")).toBe(value);
    const result = session(ordinary).call("propose_assistant_settings", creation);
    const [{ id }] = backend.pendingApprovals();
    expect(() => backend.reviewAssistantSettings(id)).toThrow(/unavailable/);
    backend.cancelAssistantSettings(id);
    expect((await result).isError).toBe(true);
  }
  const model = PROVIDERS.codex.defaultModel;
  await backend.updateSettings({ defaultModel: model });
  const result = session(ordinary).call("propose_assistant_settings", creation);
  const [{ id }] = backend.pendingApprovals();
  const preview = backend.reviewAssistantSettings(id);
  expect(preview).toMatchObject({ provider: "codex", model });
  await backend.approveAssistantSettings(id, "", "New");
  expect((await result).isError).toBeFalsy();
  expect(store.getThread(preview.primaryId)).toMatchObject({ provider: "codex", model, permissionMode: "plan" });
  await backend.updateSettings({ providers: ["claude", "codex"] });
  const folder = join(dir, "chosen");
  const direct = await backend.createAssistant({ folder, permissionMode: "auto", model: PROVIDERS.claude.defaultModel,
    profile: { name: "Direct", instructions: "" } });
  expect(direct).toMatchObject({ provider: "claude", model: PROVIDERS.claude.defaultModel, cwd: folder, permissionMode: "auto" });
});

it("keeps existing notes out of first creation", async () => {
  const t = await makeProject({ runner(thread, hooks) {
    const runner = new FakeRunner(thread, hooks);
    runner.send = () => {};
    return runner;
  } });
  const { backend, store } = t;
  onTestFinished(() => backend.shutdown());
  const caller = await backend.createThread({ projectId: t.project.id, prompt: "Hello", workspace: "local", permissionMode: "auto" });
  await waitFor(() => t.runnerThreads.some(thread => thread.id === caller.id), "active caller");
  const old = backend.assistantFolder();
  mkdirSync(old);
  writeFileSync(join(old, "notes"), "Keep");
  const propose = () => backend.proposeAssistantSettings(caller.id, null, { action: "create", name: "First", preset: "blank" });
  const denyLegacySetup = async () => {
    const blocked = expect(propose()).rejects.toThrow(/not approved/);
    const [card] = backend.pendingApprovals();
    expect(() => backend.reviewAssistantSettings(card.id)).toThrow(/setup unavailable/);
    expect(() => backend.approveAssistantSettings(card.id, "", "First")).toThrow(/pending/);
    backend.cancelAssistantSettings(card.id);
    await blocked;
    expect(store.getAssistantHome()).toBeUndefined();
    expect(store.getAssistantThread()).toBeUndefined();
    expect(readdirSync(t.dir).filter(name => name.startsWith("assistant-"))).toEqual([]);
  };
  store.setSetting("assistantPreferences", { revision: 1, items: ["Local only"] });
  await denyLegacySetup();
  store.setSetting("assistantPreferences", { revision: 2, items: [] });
  store.setSetting("assistantDisabled", true);
  await denyLegacySetup();
  store.setSetting("assistantDisabled", false);
  store.editChecklist(null, ["Existing work"], [], Date.now());
  await denyLegacySetup();
  store.editChecklist(null, [], [store.listChecklist(null)[0].id], Date.now());
  const pending = propose();
  const [{ id }] = backend.pendingApprovals();
  const preview = backend.reviewAssistantSettings(id);
  if (preview.action !== "create") throw new Error("Expected creation");
  expect(preview).toMatchObject({ first: true, draft: "" });
  expect(preview.folder).not.toBe(old);
  const saving = backend.approveAssistantSettings(id, "", "First");
  await saving;
  await pending;
  expect(store.getAssistantHome()?.id).toBe(preview.home);
  expect(store.getAssistantThread()?.id).toBe(preview.primaryId);
  expect(readdirSync(old)).toEqual(["notes"]);
  expect(readdirSync(preview.folder).sort()).toEqual([".git", "AGENTS.md", "CLAUDE.md"]);
});

it("invalidates even transient defaults, caller changes, cancellation and folder collisions during preparation", async () => {
  const { backend, store, ordinary, session, dir } = await fixture();
  for (const race of ["defaults", "permission", "cancel", "folder", "parent", "database", "user data", "concurrent"]) {
    const parent = join(dir, race);
    mkdirSync(parent);
    await backend.updateSettings({ worktreesDir: join(parent, "worktrees") });
    const result = session(ordinary).call("propose_assistant_settings", creation);
    const [{ id }] = backend.pendingApprovals();
    const preview = backend.reviewAssistantSettings(id);
    if (preview.action !== "create") throw new Error("Expected creation");
    const { folder, home, primaryId } = preview;
    const saving = backend.approveAssistantSettings(id, "", "Edited");
    if (race === "defaults") {
      const effort = backend.getSettings().defaultEffort;
      store.setSetting("defaultEffort", "high");
      store.setSetting("defaultEffort", effort);
    } else if (race === "permission") {
      store.updateThread(ordinary, { permissionMode: "plan" });
      store.updateThread(ordinary, { permissionMode: "auto" });
    } else if (race === "cancel") backend.cancelAssistantSettings(id);
    else if (race === "folder") {
      mkdirSync(folder);
      writeFileSync(join(folder, "notes"), "Keep");
    } else if (race === "parent") {
      renameSync(parent, parent + "-old");
      mkdirSync(parent);
    } else if (race === "concurrent") {
      const other = backend.assistantFolder();
      mkdirSync(join(other, ".git"), { recursive: true });
      await backend.createAssistant({ folder: other, profile: { name: "Other", instructions: "" } });
    } else {
      vi.spyOn(store, "insertThread").mockImplementationOnce(() => {
        if (race === "user data") writeFileSync(join(folder, "notes"), "Keep");
        throw new Error("DB failure");
      });
    }
    await expect(saving).rejects.toThrow();
    if (race !== "cancel") backend.cancelAssistantSettings(id);
    expect((await result).isError).toBe(true);
    expect(store.getAssistantHome(home)).toBeUndefined();
    expect(store.getThread(primaryId)).toBeUndefined();
    if (race === "folder" || race === "user data") {
      expect(readdirSync(folder)).toEqual(["notes"]);
      expect(readFileSync(join(folder, "notes"), "utf8")).toBe("Keep");
    } else expect(existsSync(folder), race).toBe(false);
  }
});

const profileFixture = () => fixture(undefined, true);

const profile = (primaryId: string, field: string, value: string) => ({
  primaryId, change: { action: "profile", field, value },
});

it("pins the reviewed assistant profile across transient changes and replacement", async () => {
  const t = await profileFixture();
  const { backend, store, assistant, ordinary } = t;
  const target = await backend.createAssistant({ profile: { name: "Target", instructions: "" } });
  const primary = target.id;
  for (const invalidate of [
    async () => { await backend.setEffort(primary, "high"); await backend.setEffort(primary, target.effort); },
    async () => { await backend.renameThread(primary, "Changed"); await backend.renameThread(primary, target.title); },
    async () => { await backend.setPermissionMode(ordinary, "plan"); await backend.setPermissionMode(ordinary, "auto"); },
    async () => { await backend.setPermissionMode(primary, "plan"); await backend.setPermissionMode(primary, target.permissionMode); },
    async () => { await backend.updateSettings({ providers: ["claude", "codex"] }); await backend.updateSettings({ providers: ["claude"] }); },
    async () => { await backend.updateSettings({ bypassAsks: "approve" }); await backend.updateSettings({ bypassAsks: "ask" }); },
    async () => { await backend.setModel(primary, PROVIDERS.claude.models[2].value); await backend.setModel(primary, target.model!); },
    () => backend.startNewSession(primary),
    async () => {
      await backend.manageAssistant(primary, "delete");
      await backend.createAssistant({ profile: { name: "Replacement", instructions: "", assistantId: target.projectId } });
    },
  ]) {
    const call = t.session(ordinary).call("propose_assistant_settings", profile(primary, "permissionMode", "bypassPermissions"));
    const [{ id }] = backend.pendingApprovals();
    backend.reviewAssistantSettings(id);
    await invalidate();
    expect(() => backend.approveAssistantSettings(id, "bypassPermissions")).toThrow();
    backend.cancelAssistantSettings(id);
    expect((await call).isError).toBe(true);
    expect(store.getThread(assistant)?.permissionMode).toBe("auto");
    expect(store.getAssistantThread(target.projectId)?.permissionMode).toBe(target.permissionMode);
  }
});

it("rechecks available models, automatic notes and inbound ownership on approval", async () => {
  const t = await profileFixture();
  const { backend, store, ordinary } = t;
  const target = await backend.createAssistant({ profile: { name: "Other", instructions: "" } });
  await backend.updateSettings({ providers: ["claude", "codex"] });
  const incoming = vi.spyOn(backend.desktops, "inbound").mockReturnValue(false);
  const statuses = backend.providerStatus();
  const installed = vi.spyOn(backend, "providerStatus").mockReturnValue(statuses);
  const custom = { label: "Available", value: "gpt-fixture" };
  const propose = () => t.session(ordinary).call("propose_assistant_settings", profile(target.id, "model", custom.value));
  backend.discoveredCodexModels = () => [custom];
  for (const invalidate of [
    () => { backend.discoveredCodexModels = () => undefined; },
    () => installed.mockReturnValue(statuses.map(s => ({ ...s, installed: s.provider === "claude" }))),
    () => incoming.mockImplementation(id => id === target.id),
    () => incoming.mockImplementation(id => id === ordinary),
    () => {
      const memory = backend.getAssistantMemory(target.projectId);
      backend.changeAssistantMemory(memory.version, { action: "automaticSaving", enabled: false, expectedOwner: memory.owner }, target.projectId);
    },
  ]) {
    const result = propose();
    const [{ id }] = backend.pendingApprovals();
    expect(backend.reviewAssistantSettings(id)).toMatchObject({ field: "model", draft: custom.value });
    invalidate();
    expect(() => backend.approveAssistantSettings(id, custom.value)).toThrow();
    backend.cancelAssistantSettings(id);
    expect((await result).isError).toBe(true);
    expect(store.getThread(target.id)?.provider).toBe("claude");
    backend.discoveredCodexModels = () => [custom];
    installed.mockReturnValue(statuses);
    incoming.mockReturnValue(false);
  }
  const result = propose();
  const [{ id }] = backend.pendingApprovals();
  backend.reviewAssistantSettings(id);
  await backend.approveAssistantSettings(id, custom.value);
  expect((await result).isError).toBeFalsy();
  expect(store.getThread(target.id)).toMatchObject({ provider: "codex", model: custom.value });
  const draft = { label: "Suggested", value: "gpt-suggested" };
  const edit = { label: "Edited", value: "gpt-edited" };
  backend.discoveredCodexModels = () => [custom, draft, edit];
  const pending = t.session(ordinary).call("propose_assistant_settings", profile(target.id, "model", draft.value));
  const [card] = backend.pendingApprovals();
  backend.reviewAssistantSettings(card.id);
  backend.discoveredCodexModels = () => [custom, draft];
  expect(() => backend.approveAssistantSettings(card.id, edit.value)).toThrow(/changed/);
  expect(store.getThread(target.id)?.model).toBe(custom.value);
  backend.cancelAssistantSettings(card.id);
  expect((await pending).isError).toBe(true);
});

it("uses live provider acknowledgements and keeps profile changes out of the proposing thread", async () => {
  const t = await profileFixture();
  const { backend, store, assistant, ordinary } = t;
  const live = t.agents.get(assistant)!;
  const request = (field: string, value: string) => {
    const call = t.session(ordinary).call("propose_assistant_settings", profile(assistant, field, value));
    const [{ id }] = backend.pendingApprovals();
    backend.reviewAssistantSettings(id);
    return { id, call };
  };
  const mode = request("permissionMode", "bypassPermissions");
  vi.spyOn(live, "setPermissionMode").mockResolvedValueOnce("plan");
  await expect(backend.approveAssistantSettings(mode.id, "bypassPermissions")).rejects.toThrow(/stricter/);
  expect(store.getThread(assistant)?.permissionMode).toBe("plan");
  backend.cancelAssistantSettings(mode.id);
  expect((await mode.call).isError).toBe(true);
  const effort = request("effort", "max");
  let done!: () => void;
  vi.spyOn(live, "setEffort").mockImplementationOnce(() => new Promise<void>(resolve => { done = resolve; }));
  const applying = backend.approveAssistantSettings(effort.id, "high");
  expect(() => backend.approveAssistantSettings(effort.id, "low")).toThrow(/pending/);
  expect(() => backend.cancelAssistantSettings(effort.id)).toThrow(/already/);
  expect(store.getThread(assistant)?.effort).toBe("medium");
  done();
  await applying;
  expect(store.getThread(assistant)?.effort).toBe("high");
  expect(JSON.stringify(await effort.call)).not.toContain("high");
  const model = PROVIDERS.claude.models[2].value;
  const change = request("model", model);
  vi.spyOn(live, "setModel").mockRejectedValueOnce(new Error("Provider refused"));
  await expect(backend.approveAssistantSettings(change.id, model)).rejects.toThrow(/refused/);
  expect(store.getThread(assistant)?.model).not.toBe(model);
  backend.cancelAssistantSettings(change.id);
  expect((await change.call).isError).toBe(true);
});

it("blocks widening an active Codex turn and refuses a busy provider switch", async () => {
  const t = await profileFixture();
  const { backend, store, ordinary } = t;
  await backend.updateSettings({ providers: ["claude", "codex"] });
  const target = await backend.createAssistant({ model: PROVIDERS.codex.defaultModel, permissionMode: "plan",
    profile: { name: "Active", instructions: "" } });
  backend.sendMessage(target.id, "hello");
  await waitFor(() => t.sessions.has(target.id), "running");
  const activeSettings = { model: target.model, effort: target.effort, permissionMode: "bypassPermissions" };
  Object.defineProperty(t.agents.get(target.id)!, "activeSettings", { value: activeSettings });
  for (const [field, value] of [["permissionMode", "auto"], ["model", PROVIDERS.claude.defaultModel]]) {
    const call = t.session(ordinary).call("propose_assistant_settings", profile(target.id, field, value));
    const [{ id }] = backend.pendingApprovals();
    expect(backend.reviewAssistantSettings(id)).toMatchObject({ activeTurn: true, busy: true, activeSettings, permissionMode: "plan" });
    await expect(backend.approveAssistantSettings(id, value)).rejects.toThrow(/Codex turn|Wait for the assistant/);
    expect(store.getThread(target.id)).toMatchObject({ permissionMode: "plan", provider: "codex" });
    backend.cancelAssistantSettings(id);
    expect((await call).isError).toBe(true);
    store.updateThread(target.id, { status: "idle" }); // The runner can still report an active turn.
  }
  const pending = t.session(ordinary).call("propose_assistant_settings", profile(target.id, "effort", "high"));
  const [card] = backend.pendingApprovals();
  backend.reviewAssistantSettings(card.id);
  activeSettings.model = "gpt-rerouted";
  expect(() => backend.approveAssistantSettings(card.id, "high")).toThrow(/changed/);
  backend.cancelAssistantSettings(card.id);
  expect((await pending).isError).toBe(true);
});

it("lets a busy assistant cancel its own switch and requires a fresh proposal once idle", async () => {
  const t = await profileFixture();
  const { backend, assistant, ordinary } = t;
  await backend.updateSettings({ providers: ["claude", "codex"] });
  const model = PROVIDERS.codex.defaultModel;
  const propose = (self: string) => t.session(self).call("propose_assistant_settings", profile(assistant, "model", model));
  const own = propose(assistant);
  const [first] = backend.pendingApprovals();
  expect(backend.reviewAssistantSettings(first.id)).toMatchObject({ busy: true });
  await expect(backend.approveAssistantSettings(first.id, model)).rejects.toThrow(/Wait for the assistant/);
  backend.cancelAssistantSettings(first.id);
  expect((await own).isError).toBe(true);
  const busy = propose(ordinary);
  const [second] = backend.pendingApprovals();
  expect(backend.reviewAssistantSettings(second.id)).toMatchObject({ busy: true });
  feedSdk(backend, assistant, { type: "result", subtype: "success", is_error: false });
  expect(() => backend.approveAssistantSettings(second.id, model)).toThrow(/changed/);
  backend.cancelAssistantSettings(second.id);
  expect((await busy).isError).toBe(true);
  const retry = propose(ordinary);
  const [third] = backend.pendingApprovals();
  expect(backend.reviewAssistantSettings(third.id)).toMatchObject({ busy: false });
  await backend.approveAssistantSettings(third.id, model);
  expect((await retry).isError).toBeFalsy();
});

it("reports a pending provider switch accurately during automatic notes", async () => {
  const t = await profileFixture();
  const { backend, store, ordinary, assistant } = t;
  await backend.updateSettings({ providers: ["claude", "codex"] });
  store.updateThread(ordinary, { permissionMode: "bypassPermissions" });
  store.updateThread(assistant, { sessionId: "active" });
  feedSdk(backend, assistant, { type: "result", subtype: "success", is_error: false });
  const result = await t.session(ordinary).call("propose_assistant_settings", profile(assistant, "model", PROVIDERS.codex.defaultModel));
  expect(result.content[0].text).toContain("Provider switch requested");
  expect(store.getThread(assistant)?.provider).toBe("claude");
  expect(backend.pendingApprovals()).toEqual([]);
});

it.each(["permissions", "removed edit", "label"])("revalidates the approved provider switch after the notes turn (%s)", async change => {
  const changed = change !== "label";
  const t = await profileFixture();
  const { backend, store, ordinary, assistant } = t;
  await backend.updateSettings({ providers: ["claude", "codex"] });
  const finish = () => feedSdk(backend, assistant, { type: "result", subtype: "success", is_error: false });
  store.updateThread(assistant, { sessionId: "active" });
  finish();
  const call = t.session(ordinary).call("propose_assistant_settings", profile(assistant, "model", PROVIDERS.codex.defaultModel));
  const [{ id }] = backend.pendingApprovals();
  expect(backend.reviewAssistantSettings(id)).toMatchObject({ busy: false, hasSession: true, automaticSaving: true });
  const selected = change === "removed edit" ? PROVIDERS.codex.models[1].value : PROVIDERS.codex.defaultModel;
  await backend.approveAssistantSettings(id, selected);
  expect((await call).isError).toBeFalsy();
  expect(store.getThread(assistant)?.provider).toBe("claude");
  if (change === "permissions") await backend.setPermissionMode(assistant, "plan");
  else backend.discoveredCodexModels = () => [{ value: PROVIDERS.codex.defaultModel, label: "Refreshed" }];
  const note = backend.getEvents(assistant).map(row => row.event).findLast(event => event.kind === "user");
  if (note?.kind !== "user") throw new Error("Expected notes turn");
  feedSdk(backend, assistant, { type: "result", subtype: "success", is_error: false, user_message_uuid: note.uuid });
  expect(store.getThread(assistant)?.provider).toBe(changed ? "claude" : "codex");
  expect(t.eventKinds(assistant).includes("new-session")).toBe(!changed);
});

// Exercise provider dispatch and cached/direct calls separately. Every outcome has an
// independent expectation so a symmetric bypass or denial also fails.
for (const path of ["server", "direct"] as const) {
  it.each(["ordinary", "assistant"] as const)(`${path} pins settings to the live caller, home and primary for %s`, async role => {
    const t = await fixture();
    const { backend, store } = t;
    const self = t[role];
    const target = await backend.createAssistant({ profile: { name: "Second", instructions: "Before" } });
    await backend.renameThread(target.id, "Renamed");
    const home = target.projectId;
    const memory = backend.getAssistantMemory(home);
    const mcp = t.session(self);
    const tool = mcp.server().tools.find(tool => tool.name === "propose_assistant_settings")!;
    const propose = (change: object = { action: "instructions", text: "Draft" }, signal?: AbortSignal) => {
      const args = { primaryId: target.id, change };
      return path === "direct" ? mcp.call("propose_assistant_settings", args, { signal }) : tool.run(args, { signal });
    };
    const pending = () => backend.pendingApprovals()[0].id;
    expect((await propose({ action: "add", text: "Draft", grants: ["account"] })).isError).toBe(true);
    const extra = { primaryId: target.id, change: { action: "instructions", text: "Draft" }, browserProfile: "alternate" };
    const unsupported = path === "direct" ? await mcp.call("propose_assistant_settings", extra) : await tool.run(extra);
    expect(unsupported.isError).toBe(true);
    expect(backend.pendingApprovals()).toEqual([]);
    const call = propose();
    const id = pending();
    expect(backend.reviewAssistantSettings(id)).toMatchObject({ home, name: "Renamed", before: "Before", draft: "Draft" });
    expect(() => backend.approveAssistantSettings(id, "x".repeat(32001))).toThrow(/Invalid/);
    backend.approveAssistantSettings(id, "Edited");
    expect((await call).isError).toBeFalsy();
    expect(backend.getAssistantInstructions(home)).toBe("Edited");
    expect(backend.getAssistantInstructions(t.home)).toBeNull();
    expect(backend.getAssistantMemory(home)).toEqual(memory);
    expect(store.getAssistantThread(home)?.id).toBe(target.id);
    for (const change of [
      async () => { await backend.renameThread(target.id, "Temporary"); await backend.renameThread(target.id, "Renamed"); },
      () => backend.renameThread(target.id, "Changed"),
      () => backend.startNewSession(target.id),
      () => { store.updateThread(target.id, { model: "different" }); store.updateThread(target.id, { model: target.model }); },
      () => { store.updateThread(self, { permissionMode: "plan" }); store.updateThread(self, { permissionMode: "auto" }); },
      async () => { await backend.setPermissionMode(target.id, "plan"); await backend.setPermissionMode(target.id, "auto"); },
      async () => { await backend.manageAssistant(target.id, "disable"); await backend.manageAssistant(target.id, "enable"); },
      () => { store.setAssistantInstructions(home, "Other"); store.setAssistantInstructions(home, "Edited"); },
      () => backend.changeAssistantPreference(0, { action: "add", text: "New" }, home),
      () => {
        // Reuse every visible field to isolate deletion from the other revision checks.
        const original = store.getThread(target.id)!;
        store.deleteThread(target.id);
        expect(() => backend.reviewAssistantSettings(pending())).toThrow(/unavailable/);
        store.insertThread(original);
        expect(store.getAssistantThread(home)?.id).toBe(target.id);
      },
      () => backend.manageAssistant(target.id, "reset"),
    ]) {
      const result = propose();
      const card = pending();
      backend.reviewAssistantSettings(card);
      await change();
      expect(() => backend.approveAssistantSettings(card, "Stale")).toThrow(/changed|unavailable/);
      backend.cancelAssistantSettings(card);
      expect((await result).isError).toBe(true);
      expect(backend.getAssistantInstructions(home)).toBe("Edited");
    }
    expect(store.getAssistantThread(home)?.id).toEqual(expect.any(String));
    expect(store.getAssistantThread(home)?.id).not.toBe(target.id);
    expect((await propose()).isError).toBe(true);
    expect(backend.getAssistantPreferences(t.home).items).toEqual([]);
  });

  it.each(["ordinary", "assistant"] as const)(`${path} creates only a fresh, reviewed Plan assistant for %s`, async role => {
    const t = await fixture();
    const { backend, store } = t;
    await backend.updateSettings({ defaultPermissionMode: "bypassPermissions", defaultEffort: "high" });
    const mcp = t.session(t[role]);
    const tool = mcp.server().tools.find(tool => tool.name === "propose_assistant_settings")!;
    const propose = (args: Record<string, unknown> = creation) => path === "direct" ? mcp.call("propose_assistant_settings", args) : tool.run(args);
    for (const change of [{ preset: "other" }, { instructions: "x".repeat(32000) }, { folder: "/tmp" },
      { permissionMode: "auto" }, { grants: ["account"] }, { privacy: "private" }, { action: "delete", index: 0 }]) {
      expect((await propose({ primaryId: null, change: { ...creation.change, ...change } })).isError).toBe(true);
    }
    expect((await propose({ ...creation, primaryId: t.assistant })).isError).toBe(true);
    expect((await propose({ primaryId: null, change: { action: "instructions", text: "" } })).isError).toBe(true);
    expect(backend.pendingApprovals()).toEqual([]);
    const result = propose();
    const [card] = backend.pendingApprovals();
    expect(card).toMatchObject({ assistantProposal: true, input: {} });
    expect(() => backend.resolveApproval(card.id, true)).toThrow(/Review/);
    expect(() => backend.approveAssistantSettings(card.id, "", "Edited")).toThrow(/pending/);
    const preview = backend.reviewAssistantSettings(card.id);
    if (preview.action !== "create") throw new Error("Expected creation");
    expect(preview).toMatchObject({ first: false, draft: ASSISTANT_INSTRUCTIONS + "\n\nExtra", effort: "high", model: backend.getSettings().defaultModel });
    expect(existsSync(preview.folder)).toBe(false);
    expect((await propose()).isError).toBe(true);
    expect(() => backend.approveAssistantSettings(card.id, "", " ")).toThrow();
    expect(() => backend.approveAssistantSettings(card.id, "x".repeat(32001), "Edited")).toThrow();
    const saving = backend.approveAssistantSettings(card.id, "Edited instructions", "Edited");
    expect(() => backend.approveAssistantSettings(card.id, "", "Replay")).toThrow(/pending/);
    await saving;
    const response = await result;
    expect(response.isError).toBeFalsy();
    expect(JSON.stringify(response)).not.toContain("Edited");
    expect(() => backend.approveAssistantSettings(card.id, "", "Replay")).toThrow(/pending/);
    const { home, primaryId, folder, provider, model } = preview;
    expect(store.getAssistantThread(home)).toMatchObject({ id: primaryId, projectId: home, title: "Edited", cwd: folder, provider, model,
      permissionMode: "plan", effort: "high", sessionId: null, status: "idle" });
    expect(t.sessions.has(primaryId)).toBe(false);
    expect(store.getAssistantHome()?.id).toBe(t.home);
    expect(backend.getAssistantInstructions(home)).toBe("Edited instructions");
    expect(backend.getAssistantBrowserProfile(home, primaryId).profile).toBe("home");
    expect(backend.getAssistantMemory(home)).toMatchObject({ automaticSaving: true, entries: [] });
  });

  it.each(["ordinary", "assistant"] as const)(`${path} rechecks the %s caller for creation without a target`, async role => {
    const { backend, store, session, ...ids } = await fixture();
    const self = ids[role];
    const mcp = session(self);
    const cached = mcp.server().tools.find(tool => tool.name === "propose_assistant_settings")!;
    const propose = () => path === "direct" ? mcp.call("propose_assistant_settings", creation) : cached.run(creation);
    const read = store.getThread.bind(store);
    for (const scope of ["inbound", { privacy: "private" }, { privacy: "unknown" }] as const) {
      const result = propose();
      const [{ id }] = backend.pendingApprovals();
      const preview = backend.reviewAssistantSettings(id);
      if (preview.action !== "create") throw new Error("Expected creation");
      const restricted = scope === "inbound"
        ? vi.spyOn(backend.desktops, "inbound").mockImplementation(key => key === self)
        : vi.spyOn(store, "getThread").mockImplementation(key =>
          key === self ? { ...read(key)!, ...scope } as Thread : read(key));
      try {
        expect(() => backend.reviewAssistantSettings(id)).toThrow(/unavailable/);
        expect(() => backend.approveAssistantSettings(id, "", "New")).toThrow(/unavailable/);
        backend.cancelAssistantSettings(id);
        expect((await result).isError).toBe(true);
        const denied = propose();
        expect(backend.pendingApprovals()).toEqual([]);
        expect((await denied).isError).toBe(true);
        expect(store.getAssistantHome(preview.home)).toBeUndefined();
        expect(store.getThread(preview.primaryId)).toBeUndefined();
        expect(existsSync(preview.folder)).toBe(false);
      } finally {
        restricted.mockRestore();
      }
    }
  });

  it.each(["ordinary", "assistant"] as const)(`${path} reviews one profile field for %s`, async role => {
    const t = await profileFixture();
    const { backend, store } = t;
    const self = t[role];
    const target = await backend.createAssistant({ profile: { name: "Editor", instructions: "Original" }, permissionMode: "plan" });
    const { id: primary, projectId: home } = target;
    const mcp = t.session(self);
    const tool = mcp.server().tools.find(tool => tool.name === "propose_assistant_settings")!;
    const invoke = (args: Record<string, unknown>) => path === "direct" ? mcp.call("propose_assistant_settings", args) : tool.run(args);
    const request = (field: string, value: string) => invoke(profile(primary, field, value));
    const settings = profile(primary, "name", "New");
    for (const args of [
      { ...settings, primaryId: null }, { ...settings, primaryId: home }, { ...settings, primaryId: t.ordinary },
      { ...settings, change: { ...settings.change, grants: ["mail"] } },
      profile(primary, "model", "unknown-model"), profile(primary, "model", PROVIDERS.codex.defaultModel),
      profile(primary, "effort", "extreme"), profile(primary, "permissionMode", "admin"), profile(primary, "privacy", "private"),
    ]) expect((await invoke(args)).isError).toBe(true);
    expect(backend.pendingApprovals()).toEqual([]);
    const watcher = await t.start(t.project.id);
    if (role === "ordinary") backend.watchThread(watcher, self, ["needs-input"]);
    const cancel = request("permissionMode", "auto");
    const [card] = backend.pendingApprovals();
    expect(card).toMatchObject({ assistantProposal: true, input: {} });
    expect(() => backend.approveAssistantSettings(card.id, "auto")).toThrow(/pending/);
    for (const allow of [false, true]) {
      expect(() => backend.answerForThread(watcher, self, card.id, { allow })).toThrow(/Only the user|private/);
    }
    expect(() => backend.resolveApproval(card.id, true)).toThrow(/Review/);
    backend.reviewAssistantSettings(card.id);
    backend.cancelAssistantSettings(card.id);
    expect((await cancel).isError).toBe(true);
    expect(() => backend.approveAssistantSettings(card.id, "auto")).toThrow(/pending/);
    expect(store.getThread(primary)?.permissionMode).toBe("plan");
    await backend.updateSettings({ providers: ["claude", "codex"] });
    for (const [field, value, edit] of [
      ["name", "Proposed", "Local edit"], ["effort", "low", "high"], ["permissionMode", "bypassPermissions", "auto"],
      ["model", PROVIDERS.claude.models[1].value, PROVIDERS.claude.models[2].value],
      ["model", PROVIDERS.claude.defaultModel, PROVIDERS.codex.defaultModel],
    ]) {
      const call = request(field, value);
      const [{ id }] = backend.pendingApprovals();
      expect(backend.reviewAssistantSettings(id)).toMatchObject({ primaryId: primary, home, field, draft: value });
      expect(() => backend.approveAssistantSettings(id, field === "name" ? " " : "invalid")).toThrow(/Unsupported/);
      await backend.approveAssistantSettings(id, edit);
      const result = await call;
      expect(result.isError).toBeFalsy();
      expect(JSON.stringify(result)).not.toContain("Local edit");
      expect(() => backend.approveAssistantSettings(id, value)).toThrow(/pending/);
      expect(store.getThread(primary)).toMatchObject({ [field === "name" ? "title" : field]: edit });
    }
    expect(store.getThread(primary)).toMatchObject({ provider: "codex", effort: "high", title: "Local edit", permissionMode: "auto" });
    expect(t.sessions.has(primary)).toBe(false);
    const browser = request("browserProfile", "off");
    const [change] = backend.pendingApprovals();
    backend.reviewAssistantSettings(change.id);
    await backend.approveAssistantSettings(change.id, "alternate");
    expect((await browser).isError).toBeFalsy();
    expect(backend.getAssistantInstructions(home)).toBe("Original");
    expect(store.getThread(t.assistant)?.title).not.toBe("Local edit");
  });

  it.each(["ordinary", "assistant"] as const)(`${path} reviews local memory saving for %s without sharing notes`, async role => {
    const t = await fixture();
    const { backend, store } = t;
    const caller = t[role];
    const mcp = t.session(caller);
    const tool = mcp.server().tools.find(tool => tool.name === "propose_assistant_settings")!;
    const target = await backend.createAssistant({ profile: { name: "Second", instructions: "" } });
    const { id: primary, projectId: home } = target;
    const request = (enabled: unknown, primaryId: string | null = primary, extra = {}) => {
      const args = { primaryId, change: { action: "automaticSaving", enabled, ...extra } };
      return path === "direct" ? mcp.call("propose_assistant_settings", args) : tool.run(args);
    };
    const read = () => backend.getAssistantMemory(home);
    const change = (enabled: boolean) => backend.changeAssistantMemory(read().version, { action: "automaticSaving", enabled }, home);
    const note = { category: "Holds" as const, text: "hidden fixture text", when: "", why: "", projectId: null, threadId: null };
    const original = backend.changeAssistantMemory(read().version, { action: "save", id: null, note }, home);
    for (const result of [await request("false"), await request(false, null), await request(false, home),
      await request(true, primary, { privacy: "private" }), await request(false, primary, { grants: [] })]) {
      expect(result.isError).toBe(true);
    }
    expect(backend.pendingApprovals()).toEqual([]);
    const unreadable = vi.spyOn(backend, "getAssistantMemory").mockImplementationOnce(() => { throw new Error(note.text); });
    const failure = await request(false);
    unreadable.mockRestore();
    expect(failure.isError).toBe(true);
    expect(JSON.stringify(failure)).not.toContain(note.text);
    const failedSave = request(false);
    const [retry] = backend.pendingApprovals();
    const reviewFailure = vi.spyOn(backend, "getAssistantMemory").mockImplementationOnce(() => { throw new Error(note.text); });
    const recovery = /^Assistant memory changed or is unavailable\. Cancel and request a new proposal\.$/;
    expect(() => backend.reviewAssistantSettings(retry.id)).toThrow(recovery);
    reviewFailure.mockRestore();
    backend.reviewAssistantSettings(retry.id);
    const writeFailure = vi.spyOn(backend, "changeAssistantMemory").mockImplementationOnce(() => { throw new Error(note.text); });
    expect(() => backend.approveAssistantSettings(retry.id, "off")).toThrow(recovery);
    writeFailure.mockRestore();
    expect(read()).toEqual(original);
    backend.cancelAssistantSettings(retry.id);
    expect(JSON.stringify(await failedSave)).not.toContain(note.text);
    const cancelled = request(false);
    const [card] = backend.pendingApprovals();
    expect(card.input).toEqual({});
    expect(() => backend.approveAssistantSettings(card.id, "off")).toThrow(/pending/);
    expect(() => backend.resolveApproval(card.id, true)).toThrow(/Review/);
    const watcher = await t.start(t.project.id);
    if (role === "ordinary") backend.watchThread(watcher, caller, ["needs-input"]);
    expect(() => backend.answerForThread(watcher, caller, card.id, { allow: true })).toThrow(/Only the user|private/);
    backend.reviewAssistantSettings(card.id);
    backend.cancelAssistantSettings(card.id);
    expect((await cancelled).isError).toBe(true);
    expect(read()).toEqual(original);
    for (const [suggested, value] of [["off", "off"], ["on", "on"], ["on", "off"], ["off", "on"]]) {
      const pending = request(suggested === "on");
      const [{ id }] = backend.pendingApprovals();
      const preview = backend.reviewAssistantSettings(id);
      expect(preview).toEqual({ action: "automaticSaving", home, primaryId: primary, name: "Second",
        before: value === "on" ? "off" : "on", draft: suggested });
      expect(() => backend.approveAssistantSettings(id, "invalid")).toThrow(/On or Off/);
      expect(() => backend.approveAssistantSettings(id, value === "on" ? "off" : "on")).toThrow(/different/);
      await backend.approveAssistantSettings(id, value);
      const result = await pending;
      expect(result.isError).toBeFalsy();
      expect(result.content).toEqual([{ type: "text", text: "User saved assistant settings. Their edits may differ from the proposal." }]);
      expect(JSON.stringify(result)).not.toContain(note.text);
      expect(read()).toMatchObject({ automaticSaving: value === "on", entries: original.entries });
      expect(backend.getAssistantMemory(t.home).automaticSaving).toBe(true);
      expect(() => backend.approveAssistantSettings(id, value)).toThrow(/pending/);
    }
    const stale = request(false);
    const [prior] = backend.pendingApprovals();
    change(false);
    expect(() => backend.reviewAssistantSettings(prior.id)).toThrow(/Cancel and request a new proposal/);
    backend.cancelAssistantSettings(prior.id);
    expect((await stale).isError).toBe(true);
    change(true);
    const live = store.getThread.bind(store);
    for (const privacy of ["private", "unknown" as "private"] as const) {
      const restricted = vi.spyOn(store, "getThread").mockImplementation(id => id === caller ? { ...live(id)!, privacy } : live(id));
      try { expect((await request(false)).isError).toBe(true); }
      finally { restricted.mockRestore(); }
    }
    for (const invalidate of [
      () => { change(false); change(true); },
      () => backend.startNewSession(primary),
      async () => { await backend.setPermissionMode(caller, "plan"); await backend.setPermissionMode(caller, "auto"); },
      () => { store.deleteThread(primary); insertPrivate(store, { ...target }); },
    ]) {
      const pending = request(false);
      const [{ id }] = backend.pendingApprovals();
      backend.reviewAssistantSettings(id);
      await invalidate();
      const before = store.getAssistantThread(home) ? read() : undefined;
      expect(() => backend.approveAssistantSettings(id, "off")).toThrow(/Cancel and request a new proposal|settings unavailable/);
      if (before) expect(read()).toEqual(before);
      backend.cancelAssistantSettings(id);
      expect((await pending).isError).toBe(true);
    }
    expect((await request(false)).isError).toBe(true);
  });

  it(`${path} discloses a full preference list only to the local reviewer`, async () => {
    const t = await fixture();
    for (let i = 0; i < MAX_PREFERENCES; i++) {
      t.backend.changeAssistantPreference(i, { action: "add", text: "Saved " + i }, t.home);
    }
    const mcp = t.session(t.ordinary);
    const tool = mcp.server().tools.find(tool => tool.name === "propose_assistant_settings")!;
    const args = { primaryId: t.assistant, change: { action: "add", text: "Draft" } };
    const result = path === "direct" ? mcp.call("propose_assistant_settings", args) : tool.run(args);
    const [card] = t.backend.pendingApprovals();
    expect(() => t.backend.reviewAssistantSettings(card.id)).toThrow(/full.*Cancel.*remove.*new proposal/);
    expect(() => t.backend.approveAssistantSettings(card.id, "Late")).toThrow(/pending/);
    t.backend.cancelAssistantSettings(card.id);
    expect((await result).content).toEqual([{ type: "text", text: "Assistant settings not approved." }]);
    expect(t.backend.getAssistantPreferences(t.home).revision).toBe(MAX_PREFERENCES);
  });

  it(`${path} keeps preference indexes local and expires drafts on abort and turn end`, async () => {
    const t = await fixture();
    const { backend, ordinary, home } = t;
    await backend.updateSettings({ bypassAsks: "approve" });
    const mcp = t.session(ordinary);
    const tool = mcp.server().tools.find(tool => tool.name === "propose_assistant_settings")!;
    const request = (change: object, signal?: AbortSignal) => {
      const args = { primaryId: t.assistant, change };
      const result = path === "direct" ? mcp.call("propose_assistant_settings", args, { signal }) : tool.run(args, { signal });
      return { result, id: backend.pendingApprovals()[0].id };
    };
    const deletion = { action: "delete", index: 0 };
    const missing = request(deletion);
    expect(() => backend.reviewAssistantSettings(missing.id)).toThrow(/not found/);
    backend.cancelAssistantSettings(missing.id);
    expect((await missing.result).content).toEqual([{ type: "text", text: "Assistant settings not approved." }]);
    const add = request({ action: "add", text: "Draft" });
    expect(backend.reviewAssistantSettings(add.id)).toMatchObject({ before: "" });
    backend.approveAssistantSettings(add.id, "First");
    expect((await add.result).isError).toBeFalsy();
    const stale = request(deletion);
    expect(backend.reviewAssistantSettings(stale.id)).toMatchObject({ before: "First" });
    backend.changeAssistantPreference(1, { action: "edit", index: 0, text: "Second" }, home);
    expect(() => backend.approveAssistantSettings(stale.id, "")).toThrow(/changed/);
    backend.cancelAssistantSettings(stale.id);
    expect((await stale.result).isError).toBe(true);
    const remove = request(deletion);
    expect(backend.reviewAssistantSettings(remove.id)).toMatchObject({ before: "Second" });
    backend.approveAssistantSettings(remove.id, "");
    expect((await remove.result).isError).toBeFalsy();
    for (const abort of [true, false]) {
      const controller = new AbortController();
      const draft = request({ action: "add", text: "Draft" }, controller.signal);
      backend.reviewAssistantSettings(draft.id);
      if (abort) controller.abort();
      else feedSdk(backend, ordinary, { type: "result", subtype: "success", is_error: false });
      expect((await draft.result).isError).toBe(true);
      expect(() => backend.approveAssistantSettings(draft.id, "Late")).toThrow(/pending/);
      expect(backend.getAssistantPreferences(home).items).toEqual([]);
    }
  });

  for (const role of ["ordinary", "assistant"] as const) it.each(["caller", "target"].flatMap(side => ["add", "name", "browserProfile"].map(action => ({ side, action }))))(
    `${path} ${role} rejects a private settings $side at review, apply and proposal ($action)`, async ({ side, action }) => {
    const t = await fixture();
    const mcp = t.session(t[role]);
    const tool = mcp.server().tools.find(tool => tool.name === "propose_assistant_settings")!;
    const target = await t.backend.createAssistant({ profile: { name: "Second", instructions: "" } });
    const args = action === "browserProfile" ? profile(target.id, action, "off") : action === "name" ? profile(target.id, "name", "New") : { primaryId: target.id, change: { action: "add", text: "Draft" } };
    const propose = () => path === "direct" ? mcp.call("propose_assistant_settings", args) : tool.run(args);
    const result = propose();
    const [card] = t.backend.pendingApprovals();
    t.backend.reviewAssistantSettings(card.id);
    const original = t.store.getThread(side === "caller" ? t[role] : target.id)!;
    t.store.deleteThread(original.id);
    // The default assistant cannot have a private home.
    const projectId = original.id === t.assistant
      ? t.store.insertProject({ id: "hidden-home", name: "Hidden", path: t.dir + "/hidden", assistant: true, setupScript: "", createdAt: 0 }).id
      : original.projectId;
    insertPrivate(t.store, { ...original, projectId });
    // The store resolves private threads for their own lifecycle; shared lookups don't.
    expect(t.store.getThread(original.id)?.privacy).toBe("private");
    expect(t.backend.getThread(original.id)).toBeUndefined();
    expect(() => t.backend.reviewAssistantSettings(card.id)).toThrow(/Unknown thread|unavailable/);
    expect(() => t.backend.approveAssistantSettings(card.id, action === "browserProfile" ? "off" : "Edited")).toThrow(/Unknown thread|unavailable/);
    t.backend.cancelAssistantSettings(card.id);
    expect((await result).isError).toBe(true);
    expect((await propose()).isError).toBe(true);
  });

  it.each(["ordinary", "assistant"] as const)(`${path} rejects a private %s at role proposal and apply`, async caller => {
    const t = await fixture();
    const self = t[caller];
    const mcp = t.session(self);
    const tool = mcp.server().tools.find(tool => tool.name === "propose_worker_role")!;
    const args = { role: { projectId: null, name: "Docs", text: "Review" } };
    const propose = () => path === "direct" ? mcp.call("propose_worker_role", args) : tool.run(args);
    const pending = propose();
    const [card] = t.backend.pendingApprovals();
    const original = t.store.getThread(self)!;
    const home = t.store.insertProject({ id: "hidden-home", name: "Hidden", path: t.dir + "/hidden",
      assistant: true, setupScript: "", createdAt: 0 });
    // Only an older version makes private threads. Replace the fixture row under a cached session to exercise live resolution.
    t.store.deleteThread(self);
    insertPrivate(t.store, { ...original, projectId: original.assistant ? home.id : original.projectId });
    expect(t.store.getThread(self)?.privacy).toBe("private");
    expect(t.backend.getThread(self)).toBeUndefined();
    if (original.assistant) {
      expect(t.store.isPrivateHome(home.id)).toBe(true);
      const visible = t.session(t.ordinary);
      const hidden = await visible.call("propose_worker_role", { role: { ...args.role, projectId: home.id } });
      expect(hidden).toMatchObject({ isError: true, content: [{ text: "Worker role unavailable." }] });
    }
    expect(await propose()).toMatchObject({ isError: true, content: [{ text: "Thread unavailable." }] });
    expect(() => t.backend.approveWorkerRole(card.id, card.roleProposal!.draft)).toThrow(/Unknown thread|unavailable/);
    expect(t.backend.listTemplates()).toEqual([]);
    t.backend.resolveApproval(card.id, false);
    expect((await pending).isError).toBe(true);
  });

  it.each(["ordinary", "assistant"] as const)(`${path} enforces every relaunch policy for %s`, async caller => {
    const prepare = vi.fn(async () => ({ label: "test", built: null, warning: "Database mismatch", migrates: 0, log: "test" }));
    const relaunchInto = vi.fn(async () => {});
    const t = await fixture(undefined, false, { prepare, relaunchInto, launchedFor: null });
    const mcp = t.session(t[caller]);
    const run = () => path === "direct" ? mcp.call("relaunch_nimis", { branch: "main" })
      : mcp.server().tools.find(tool => tool.name === "relaunch_nimis")!.run({ branch: "main" });
    await t.backend.updateSettings({ relaunchPolicy: "never" });
    expect((await run()).content[0]).toMatchObject({ text: expect.stringContaining("disabled") });
    expect(prepare).not.toHaveBeenCalled();
    await t.backend.updateSettings({ relaunchPolicy: "ask" });
    const pending = run();
    await waitFor(() => t.backend.pendingApprovals().length === 1, "relaunch prompt");
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false);
    await pending;
    expect(relaunchInto).not.toHaveBeenCalled();
    await t.backend.updateSettings({ relaunchPolicy: "approve" });
    expect((await run()).content[0]).toMatchObject({ text: expect.stringContaining("Database mismatch") });
    expect(relaunchInto).toHaveBeenCalledOnce();
    expect(t.backend.pendingApprovals()).toEqual([]);
  });

  it.each(["ordinary", "assistant"] as const)(`${path} applies validated bypass profiles and follow-ups for %s`, async caller => {
    const t = await fixture();
    const { backend, project, assistant, home } = t;
    const self = t[caller];
    t.store.updateThread(self, { permissionMode: "bypassPermissions" });
    const mcp = t.session(self);
    const tool = mcp.server().tools.find(tool => tool.name === "propose_assistant_settings")!;
    const propose = (args: Record<string, unknown>) => path === "direct" ? mcp.call("propose_assistant_settings", args) : tool.run(args);
    expect((await propose(profile(assistant, "browserProfile", "shared"))).isError).toBe(true);
    expect(backend.getAssistantBrowserProfile(home, assistant)).toMatchObject({ profile: "home", revision: 0 });
    expect((await propose(profile(assistant, "browserProfile", "alternate"))).isError).toBeFalsy();
    expect(backend.getAssistantBrowserProfile(home, assistant)).toMatchObject({ profile: "alternate", revision: 1 });
    expect((await propose({ primaryId: assistant, change: { action: "automaticSaving", enabled: false } })).isError).toBeFalsy();
    expect(backend.getAssistantMemory(home).automaticSaving).toBe(false);
    const abort = new AbortController();
    const cancelled = path === "direct" ? mcp.call("propose_assistant_settings", creation, { signal: abort.signal })
      : tool.run(creation, { signal: abort.signal });
    abort.abort();
    expect((await cancelled).isError).toBe(true);
    expect(backend.listThreads().some(thread => thread.title === "Suggested")).toBe(false);
    expect((await propose(creation)).isError).toBeFalsy();
    const owner = backend.listThreads().find(thread => thread.assistant && thread.title === "Suggested")!;
    expect(owner.permissionMode).toBe("plan");
    const change = { action: "followUp", name: "Report", prompt: "Summarize", projectId: project.id,
      when: { kind: "cron", cron: "@daily" }, workspace: "local", delivery: "assistant", threadId: null, condition: "ready" };
    expect((await propose({ primaryId: owner.id, change: { ...change, projectId: home } })).isError).toBe(true);
    expect(backend.listSchedules()).toEqual([]);
    expect((await propose({ primaryId: owner.id, change })).isError).toBeFalsy();
    expect(backend.listSchedules()).toMatchObject([{ name: change.name, prompt: change.prompt, when: change.when,
      route: { primaryId: owner.id, delivery: "assistant" } }]);
    expect(backend.pendingApprovals()).toEqual([]);
  });

  it.each(["ordinary", "assistant"] as const)(`${path} applies shared changes and checks bypass authority for %s`, async caller => {
    const t = await fixture();
    const self = t[caller];
    const worker = await t.start(t.project.id);
    const mcp = t.session(self);
    const invoke = (name: NimisToolName, args: Record<string, unknown>) => path === "direct"
      ? mcp.call(name, args) : mcp.server().tools.find(tool => tool.name === name)!.run(args);
    t.store.updateThread(self, { permissionMode: "bypassPermissions" });
    t.store.updateThread(worker, { permissionMode: "bypassPermissions" });
    const role = { projectId: null, name: "Docs", text: "Review" };
    expect((await invoke("propose_worker_role", { role })).isError).toBeFalsy();
    const saved = t.backend.listTemplates().find(template => template.name === role.name)!;
    expect(saved).toMatchObject(role);
    expect((await invoke("propose_worker_role", { role: { ...role, replaceRoleId: saved.id, text: "Revise" } })).isError).toBeFalsy();
    expect(t.store.getTemplate(saved.id)?.text).toBe("Revise");
    expect((await invoke("propose_assistant_settings", { primaryId: t.assistant, change: { action: "add", text: "Concise" } })).isError).toBeFalsy();
    expect(t.backend.getAssistantPreferences(t.home).items).toEqual(["Concise"]);
    expect(t.backend.pendingApprovals()).toEqual([]);
    t.backend.watchThread(self, worker, ["needs-input"]);
    const elicit = t.sessions.get(worker)!.elicit!;
    const controller = new AbortController();
    const raw = { serverName: "demo", environmentId: "desktop-only", mode: "form", message: "Pick a count",
      requestedSchema: { type: "object", properties: { count: { type: "integer", minimum: 1 } }, required: ["count"] } };
    for (const unsafe of [{ serverName: "private-key" }, { message: "Enter your password" },
      { requestedSchema: { type: "object", properties: { key: { type: "string", enum: ["x".repeat(32)] } } } }]) {
      expect(await elicit(parseForm({ ...raw, ...unsafe })!, controller.signal)).toEqual({ action: "cancel" });
      expect(t.backend.pendingForms(self, worker)).toEqual([]);
    }
    const pending = elicit(parseForm(raw)!, controller.signal);
    const details = await invoke("get_thread", { threadId: worker });
    if (details.content[0].type !== "text") throw new Error("Missing details");
    const [{ approvalId, form }] = JSON.parse(details.content[0].text).waitingFor;
    expect(form.fields[0].name).toBe("count");
    expect(form).not.toHaveProperty("environment");
    t.backend.unwatchThread(self, worker);
    expect(JSON.stringify(await invoke("get_thread", { threadId: worker }))).not.toContain(raw.message);
    const answer = (count: string) => invoke("answer_question", { threadId: worker, approvalId, answers: { count } });
    expect((await answer("2")).isError).toBe(true);
    t.backend.watchThread(self, worker, ["needs-input"]);
    expect((await answer("0")).isError).toBe(true);
    expect((await answer("2")).isError).toBeFalsy();
    expect(await pending).toEqual({ action: "accept", values: { count: "2" } });
    expect((await answer("3")).isError).toBe(true);
    expect(t.backend.pendingForms(self, worker)).toEqual([]);
    await t.backend.updateSettings({ bypassAsks: "ask" });
    for (const check of ["check", "wide-removal", "sandbox"] as const) {
      const decision = t.sessions.get(worker)!.requestApproval("Read", {}, check, undefined, new AbortController().signal,
        undefined, check, false);
      const [{ id: approvalId }] = t.backend.pendingApprovals();
      const allow = () => invoke("answer_approval", { threadId: worker, approvalId, allow: true, userRequested: true });
      expect(t.backend.allowBlocked(self, approvalId)).toBeNull();
      t.store.updateThread(self, { permissionMode: "auto" });
      expect((await allow()).isError).toBe(true);
      t.store.updateThread(self, { permissionMode: "bypassPermissions" });
      expect((await allow()).isError).toBeFalsy();
      expect(await decision).toMatchObject({ allow: true });
    }
    // A bypass watcher can't allow a check from a thread that isn't in bypass itself.
    t.store.updateThread(worker, { permissionMode: "auto" });
    const outside = t.sessions.get(worker)!.requestApproval("Read", {}, "outside", undefined, controller.signal, undefined, "check", false);
    const [{ id: outsideId }] = t.backend.pendingApprovals();
    expect((await invoke("answer_approval", { threadId: worker, approvalId: outsideId, allow: true, userRequested: true })).isError).toBe(true);
    t.backend.resolveApproval(outsideId, false);
    expect(await outside).toMatchObject({ allow: false });
    t.store.updateThread(worker, { permissionMode: "bypassPermissions" });
    // Even a bypass peer cannot override protected requests under Approve.
    await t.backend.updateSettings({ bypassAsks: "approve" });
    for (const [name, safety, restriction] of [
      ["Read", "sandbox", true], ["Login", null, true], ["Write", null, "rule"],
      ["mcp__nimis__delete_schedule", null, "rule"], ["mcp__nimis__relaunch_nimis", null, "rule"],
    ] as const) {
      const decision = t.sessions.get(worker)!.requestApproval(name, {}, name, undefined, controller.signal, undefined, safety, restriction);
      const [{ id: approvalId }] = t.backend.pendingApprovals();
      const args = { threadId: worker, approvalId, allow: true };
      expect(t.backend.allowBlocked(self, approvalId)).toBeTruthy();
      expect((await invoke("answer_approval", args)).isError).toBe(true);
      const explicit = await invoke("answer_approval", { ...args, userRequested: true });
      if (name === "Write") {
        expect(explicit.isError).toBeFalsy();
        expect(await decision).toMatchObject({ allow: true });
      } else {
        expect(explicit.isError).toBe(true);
        t.backend.resolveApproval(approvalId, false);
        expect(await decision).toMatchObject({ allow: false });
      }
    }
  });

  it.each(["ordinary", "assistant"] as const)(`${path} expires %s role drafts outside bypass mode`, async caller => {
    const t = await fixture();
    const self = t[caller];
    await t.backend.updateSettings({ bypassAsks: "approve" });
    const role = { projectId: null, name: "Docs", text: "Review" };
    const mcp = t.session(self);
    const tool = mcp.server().tools.find(tool => tool.name === "propose_worker_role")!;
    const propose = (args: Record<string, unknown>, signal?: AbortSignal) => path === "direct"
      ? mcp.call("propose_worker_role", args, { signal }) : tool.run(args, { signal });
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    const withModel = { role: { ...role, model: "gpt-6.3-astra" } };
    const pending = propose(withModel);
    const [review] = t.backend.pendingApprovals();
    await t.backend.updateSettings({ providers: ["claude"] });
    expect(() => t.backend.approveWorkerRole(review.id, review.roleProposal!.draft)).toThrow(/enabled provider/);
    t.backend.resolveApproval(review.id, false);
    expect((await pending).isError).toBe(true);
    expect((await propose(withModel)).isError).toBe(true);
    expect((await mcp.call("propose_worker_role", { role: { ...role, accounts: ["extra"] } })).isError).toBe(true);
    expect((await tool.run({ role: { ...role, privacy: "private" } })).isError).toBe(true);
    for (const abort of [true, false]) {
      const controller = new AbortController();
      const result = propose({ role }, controller.signal);
      const [card] = t.backend.pendingApprovals();
      if (abort) controller.abort();
      else feedSdk(t.backend, self, { type: "result", subtype: "success", is_error: false });
      expect((await result).isError).toBe(true);
      expect(() => t.backend.approveWorkerRole(card.id, card.roleProposal!.draft)).toThrow(/no longer/);
      expect(t.backend.listTemplates()).toEqual([]);
    }
  });

  it.each(["ordinary", "assistant"] as const)(path + " binds requested worker creation to the current %s turn", async role => {
    const t = await fixture();
    const self = t[role];
    const mcp = t.session(self);
    const tool = mcp.server().tools.find(d => d.name === "create_thread")!;
    const args = { project: t.project.id, prompt: "one", workspace: "local", watch: [], overrideUsageStop: true };
    const start = (signal?: AbortSignal) => path === "direct" ? mcp.call("create_thread", args, { signal }) : tool.run(args, { signal });
    const count = t.backend.listThreads().length;
    const controller = new AbortController();
    const lookup = vi.spyOn(t.backend["threadLinks"], "lookUpGitHubRepo").mockImplementationOnce(async () => {
      controller.abort();
      return null;
    });
    try {
      expect((await start(controller.signal)).isError).toBe(true);
      expect(lookup).toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
    }
    const withdraw = vi.spyOn(t.backend["threadLinks"], "lookUpGitHubRepo").mockImplementationOnce(async () => {
      t.backend.sendUserMessage(self, "stop");
      return null;
    });
    try {
      expect((await start()).isError).toBe(true);
      expect(withdraw).toHaveBeenCalled();
    } finally {
      withdraw.mockRestore();
    }
    expect(t.backend.listThreads()).toHaveLength(count);
    await t.backend.interruptThread(self);
    feedSdk(t.backend, self, { type: "result", subtype: "success", is_error: false });
    expect((await start()).isError).toBe(true);
    expect(t.backend.listThreads()).toHaveLength(count);
  });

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
      if (!tool) throw new Error(`Missing ${name} for ${role}`);
      const result = path === "direct"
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
    // Cloning runs only when the user asked, never in plan mode or for an inbound or private thread.
    const github = githubRemotes(t.dir);
    github.create("acme/cloned");
    const registered = backend.listProjects().length;
    const clone = { repo: "acme/cloned", userRequested: true };
    await invoke("add_project", { repo: clone.repo }, /userRequested/);
    // Refused here, before a paired desktop hears of it.
    const addedThere = vi.spyOn(backend.desktops, "addProjectPaired");
    await invoke("add_project", { repo: clone.repo, device: "elsewhere" }, /userRequested/);
    await invoke("add_project", { path: t.repo, device: "elsewhere" }, /userRequested/);
    await invoke("add_project", { ...clone, path: t.repo }, /Give either path/);
    await invoke("add_project", { path: t.repo, cloneTo: "elsewhere" }, /cloneTo is where to clone repo/);
    await invoke("add_project", { repo: clone.repo, cloneTo: "elsewhere" }, /userRequested/);
    await invoke("add_project", { ...clone, cloneTo: join(t.repo, "inside") }, /in the project/);
    await invoke("add_project", { ...clone, repo: "--upload-pack=x/y" }, /owner\/repo/);
    await invoke("add_project", { ...clone, device: "elsewhere" }, /No paired desktop/);
    t.store.updateThread(self, { permissionMode: "plan" });
    await invoke("add_project", clone, /plan mode/);
    t.store.updateThread(self, { permissionMode: "auto" });
    const inbound = vi.spyOn(backend.desktops, "inbound").mockReturnValue(true);
    await invoke("add_project", clone, /Paired workers cannot/);
    await invoke("add_project", { path: t.repo, device: "elsewhere", userRequested: true }, /Paired workers cannot/);
    inbound.mockRestore();
    const concealed = vi.spyOn(backend, "isLocalOnly").mockReturnValue(true);
    await invoke("add_project", clone, /unavailable/);
    concealed.mockRestore();
    expect(backend.listProjects()).toHaveLength(registered);
    expect(existsSync(join(t.dir, "clones"))).toBe(false);
    expect(addedThere).not.toHaveBeenCalled();
    const cloned = JSON.parse(await invoke("add_project", clone));
    expect(cloned).toEqual({ id: expect.any(String), name: "cloned", path: join(t.dir, "clones/cloned") });
    expect(JSON.parse(await invoke("add_project", { ...clone, repo: "https://github.com/Acme/Cloned.git" }))).toEqual(cloned);
    await backend.removeProject(cloned.id);
    await invoke("list_threads");
    expect(JSON.parse(await invoke("desktop_work")).jobs).toEqual([]);
    await invoke("manage_desktop_work", {action:"start",request:crypto.randomUUID(),device:crypto.randomUUID()}, /pair the desktops/);
    await invoke("get_usage");
    // Settings: shown to either role, changed only on the user's request, never the usage stop or relaunch policy.
    const shown = JSON.parse(await invoke("change_settings"));
    expect(shown).toMatchObject({ wakeAlarms: backend.getSettings().wakeAlarms });
    await invoke("change_settings", { wakeAlarms: !shown.wakeAlarms }, /userRequested/);
    expect(backend.getSettings().wakeAlarms).toBe(shown.wakeAlarms);
    // The server path parses like a provider that strips unknown keys; both providers reject them first (runner tests).
    if (path === "direct") {
      await invoke("change_settings", { usageStopPercent: 50, userRequested: true }, /usageStopPercent/);
      await invoke("change_settings", { suggestReplies: "all", userRequested: true }, /suggestReplies/);
      expect(backend.getSettings().suggestReplies).toBe("off");
      await invoke("change_settings", { workerModels: { ...DEFAULT_WORKER_MODELS, enabled: true }, userRequested: true }, /workerModels/);
      await invoke("change_settings", { relaunchPolicy: "assistant", userRequested: true }, /relaunchPolicy/);
      // Sessions from before an update can still know the settings of the modes Nimis had.
      await invoke("change_settings", { attentionMode: "focus", userRequested: true }, /attentionMode/);
      await invoke("change_settings", { sleepMode: true, userRequested: true }, /sleepMode/);
      await invoke("change_settings", { beads: "write", userRequested: true }, /beads/);
    }
    expect(JSON.parse(await invoke("change_settings", { wakeAlarms: !shown.wakeAlarms, userRequested: true })))
      .toMatchObject({ wakeAlarms: !shown.wakeAlarms });
    expect(JSON.parse(await invoke("change_settings", { threadId, autoSettle: false, userRequested: true })))
      .toMatchObject({ thread: { threadId, autoSettle: false } });
    // How threads ask is the user's to choose, as a default or for one thread.
    await invoke("change_settings", { agentQuestions: "ask" }, /userRequested/);
    expect(JSON.parse(await invoke("change_settings", { agentQuestions: "dashboard", threadId, questions: "decide", userRequested: true })))
      .toMatchObject({ agentQuestions: "dashboard", thread: { threadId, questions: "decide" } });
    await invoke("change_settings", { agentQuestions: "decide", threadId, questions: "default", userRequested: true });
    await invoke("change_settings", { threadId, hideFromComputers: true }, /userRequested/);
    await invoke("change_settings", { hideThreadsByDefault: true }, /userRequested/);
    expect(t.store.isHiddenFromComputers(threadId)).toBe(false);
    expect(JSON.parse(await invoke("change_settings", { threadId, hideFromComputers: true, hideThreadsByDefault: true, userRequested: true })))
      .toMatchObject({ hideThreadsByDefault: true, thread: { threadId, hideFromComputers: true } });
    await invoke("change_settings", { hideThreadsByDefault: false, userRequested: true });
    expect(JSON.parse(await invoke("change_settings", { threadId, hideFromComputers: false, userRequested: true })).thread).toMatchObject({ hideFromComputers: false });
    await invoke("change_settings", { wakeAlarms: shown.wakeAlarms, threadId, autoSettle: true, userRequested: true });
    // Themes: read by either role, changed only on the user's request, and never with anything but colors.
    const palette = { background: "#101418", text: "#e8eef4", accent: "#4cc2ff" };
    expect(JSON.parse(await invoke("get_themes"))).toMatchObject({ showing: "system", themes: [] });
    await invoke("change_theme", { action: "create", name: "Dusk", dark: palette }, /userRequested/);
    await invoke("change_theme", { action: "apply", theme: "dark", name: "Dusk", userRequested: true }, /doesn't take name/);
    expect(backend.themes.list()).toEqual([]);
    const theme = JSON.parse(await invoke("change_theme", { action: "create", name: "Dusk", dark: palette, userRequested: true })).showing.id;
    expect(backend.themes.state()).toMatchObject({ shared: theme, themes: [{ name: "Dusk" }] });
    await invoke("change_theme", { action: "update", theme, light: { ...palette, background: "#f4f6f8", text: "#101418" }, userRequested: true });
    await invoke("change_theme", { action: "update", theme, image: "https://example.com/a.png", userRequested: true }, /not an address/);
    await invoke("change_theme", { action: "update", theme, image: "attached", userRequested: true }, /hasn't attached/);
    await invoke("change_theme", { action: "apply", theme: "dark", device: "Phone", userRequested: true }, /No device is paired/);
    expect(backend.themes.must(theme)).not.toHaveProperty("image");
    await invoke("change_theme", { action: "apply", theme: "light" }, /userRequested/);
    await invoke("change_theme", { action: "delete", theme }, /userRequested/);
    expect(backend.themes.state().shared).toBe(theme);
    await invoke("change_theme", { action: "delete", theme, userRequested: true });
    expect(backend.themes.state()).toEqual({ themes: [], shared: "system" });
    await invoke("get_thread", target);
    await invoke("get_events", target);
    await invoke("search_thread", { threadId, query: "hello" });
    await invoke("get_queue", target);
    await invoke("list_tasks", target);
    await invoke("get_changes", target);
    const manage = { userRequested: true, threadId, change: { action: "effort", effort: "high" } };
    await invoke("manage_thread", { ...manage, change: { action: "permission", permissionMode: "bypassPermissions" } }, /permission/);
    for (const change of [manage.change, { action: "delete", removeWorktree: false }]) await invoke("manage_thread", { threadId, change }, /userRequested/);
    expect(t.thread(threadId)?.effort).not.toBe("high");
    await invoke("manage_thread", manage);
    expect(t.thread(threadId)?.effort).toBe("high");
    const movable = await t.start(project);
    await backend.updateSettings({ providers: ["claude", "codex"] });
    const installed = vi.spyOn(backend, "providerStatus").mockReturnValue((["claude", "codex"] as const).map(provider => ({ provider, installed: true, path: null })));
    const move = { threadId: movable, change: { action: "provider", provider: "codex", effort: "low" } };
    await invoke("manage_thread", { ...move, userRequested: true }, /Wait for the turn/);
    await backend.interruptThread(movable);
    feedSdk(backend, movable, { type: "result", subtype: "success", is_error: false });
    await invoke("manage_thread", move, /userRequested/);
    await invoke("manage_thread", { ...move, userRequested: true, threadId: self }, /unavailable|own provider/);
    expect(t.thread(movable)?.provider).toBe("claude");
    expect(JSON.parse(await invoke("manage_thread", { ...move, userRequested: true }))).toMatchObject({ provider: "codex", effort: "low", permissionMode: "auto" });
    expect(t.thread(movable)).toMatchObject({ provider: "codex", permissionMode: "auto" });
    installed.mockRestore();
    await backend.updateSettings({ providers: ["claude"] });
    const repoEdit = { userRequested: true, projectId: project, change: { action: "update", name: "Renamed" } };
    await invoke("manage_project", { ...repoEdit, change: { action: "update", defaults: { permissionMode: "bypassPermissions" } } }, /permission/);
    await invoke("manage_project", repoEdit);
    expect(backend.listProjects().find(p => p.id === project)?.name).toBe("Renamed");
    const disposable = await backend.addProject(makeClone(tempDir()).clone);
    const previousMode = backend.getSettings().defaultPermissionMode;
    const settingsPatch = { defaults: { permissionMode: "plan", model: "claude-sonnet-5-5" }, setupScript: "echo prepared" };
    const editProject = { projectId: disposable.id, change: { action: "update", ...settingsPatch } };
    const current = () => backend.listProjects().find(p => p.id === disposable.id)!;
    const beforeEdit = current();
    const editor = tools.server().tools.find(d => d.name === "manage_project")!;
    expect((path === "direct" ? await tools.call("manage_project", editProject) : await editor.run(editProject)).isError).toBe(true);
    expect(current()).toEqual(beforeEdit);
    t.store.updateThread(self, { permissionMode: "plan" });
    await invoke("manage_project", { ...editProject, userRequested: true }, /plan mode/);
    expect(current()).toEqual(beforeEdit);
    t.store.updateThread(self, { permissionMode: "auto" });
    await invoke("manage_project", { ...editProject, userRequested: true });
    expect(current()).toMatchObject(settingsPatch);
    const modelEdit = { ...repoEdit, projectId: disposable.id, change: { action: "update", defaults: { model: "x".repeat(201) } } };
    const updateTool = tools.server().tools.find(d => d.name === "manage_project")!;
    const retention = { ...repoEdit, projectId: disposable.id, change: { action: "update", saveCodexImages: true } };
    expect((path === "direct" ? await tools.call("manage_project", retention) : await updateTool.run(retention)).isError).toBe(true);
    expect(current()?.saveCodexImages).toBeFalsy();
    expect((path === "direct" ? await tools.call("manage_project", modelEdit) : await updateTool.run(modelEdit)).isError).toBe(true);
    expect(backend.newThreadDefaults(disposable.id).defaultModel).toBe("claude-sonnet-5-5");
    await backend.updateSettings({ defaultPermissionMode: "bypassPermissions" });
    await invoke("manage_project", { ...repoEdit, projectId: disposable.id, change: { action: "update", defaults: { effort: "high" } } }, /permission/);
    expect(backend.newThreadDefaults(disposable.id).defaultPermissionMode).toBe("plan");
    await backend.updateSettings({ defaultPermissionMode: previousMode });
    for (const [name, args] of [
      ["send_message", { threadId, text: "skip", overrideUsageStop: true }],
      ["watch_thread", { threadId, events: ["finished"] }],
      ["create_thread", { prompt: "skip", watch: [] }],
      ["add_project", { repo: "acme/skip", userRequested: true }],
    ] as const) {
      const malformed = { ...args, delivry: "idleOnly" };
      const tool = tools.server().tools.find(d => d.name === name)!;
      const result = path === "direct" ? await tools.call(name, malformed) : await tool.run(malformed);
      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("delivry") });
    }
    const remove = { projectId: disposable.id, userRequested: true, change: { action: "remove" } };
    const management = tools.server().tools.find(d => d.name === "manage_project")!;
    for (const malformed of [{ ...remove, userRequested: false }, { ...remove, keepThreads: true }]) {
      const result = path === "direct" ? await tools.call("manage_project", malformed) : await management.run(malformed);
      expect(result.isError).toBe(true);
      expect(backend.listProjects().some(p => p.id === disposable.id)).toBe(true);
    }
    if (role === "ordinary") await invoke("manage_project", { ...remove, projectId: t.project.id }, /another project/);
    const hiddenThread = withhold(t.store, (await backend.createThread({ projectId: disposable.id, workspace: "local", prompt: "local", fromUser: true })).id);
    await invoke("manage_project", remove, /^Project cannot be removed\.$/);
    expect(t.thread(hiddenThread.id)).toBeDefined();
    await backend.deleteThread(hiddenThread.id, false);
    await invoke("manage_project", remove);
    expect(backend.listProjects().some(p => p.id === disposable.id)).toBe(false);
    expect(existsSync(disposable.path)).toBe(true);
    await invoke("get_diff", { threadId, section: "staged", path: "a" }, /Inspection unavailable/);
    await invoke("read_message", { threadId, seq: 1, offset: 0, proof: "forged" }, /Inspection unavailable/);
    const workerTree = await backend.createThread({ projectId: project, prompt: "inspect", workspace: "worktree", permissionMode: "auto" });
    const tree = { threadId: workerTree.id };
    await waitFor(() => t.sessions.has(workerTree.id), "worktree ready");
    const report = "Inspection result. ".repeat(50);
    t.store.appendEvent(workerTree.id, { kind: "reply", blocks: [{ type: "text", text: report }] });
    const cursor = JSON.parse(await invoke("get_events", tree)).items[0].read_message;
    expect(JSON.parse(await invoke("read_message", { ...tree, ...cursor })).text).toBe(report);
    commit(t.thread(workerTree.id)!.worktreePath!, "code.ts", "one line\n");
    const file = { section: "committed", path: "code.ts" };
    expect(JSON.parse(await invoke("get_changes", tree)).items).toContainEqual({ ...file, added: 1, removed: 0 });
    expect(JSON.parse(await invoke("get_diff", { ...tree, ...file })).patch).toContain("+one line");
    expect(JSON.parse(await invoke("get_diff", { ...tree, ...file })).hunks).toEqual([{ oldStart: 0, newStart: 1, added: 1, removed: 0 }]);
    await invoke("wake_user", { requestId: "disabled", message: "test" }, /alarms are off|desktop app/);
    expect(t.wake).not.toHaveBeenCalled();
    await backend.updateSettings({ wakeAlarms: true });
    expect(JSON.parse(await invoke("wake_user", { requestId: "enabled", message: "test" })).alarm).toBe("started");
    expect(t.wake).toHaveBeenCalledTimes(1);
    await invoke("relaunch_nimis", {}, /desktop app/);

    for (const [name, args] of [
      ["read_code", { path: "README.md" }], ["search_code", { query: "hi" }], ["git_log", {}],
    ] as const) {
      expect(await invoke(name, { project, ...args })).toContain("origin/main");
      await invoke(name, { project: t.home, ...args }, /No project/);
    }

    async function checkPrompt(id: string, words: string) {
      await waitFor(() => t.sessions.has(id), "prompt session");
      const messages = () => backend.getEvents(id).flatMap(({ event }) => event.kind === "user" ? [event] : []);
      expect(messages().filter(e => e.text.includes(words) && e.fromUser)).toEqual([]);
      backend.sendUserMessage(id, "fresh ship instruction");
      await backend.sendQueuedMessage(t.store.listQueue(id)[0].id, "steer");
      expect(messages().at(-1)).toMatchObject({ text: "fresh ship instruction", fromUser: true });
    }

    const create = { project, workspace: "local", prompt: "ship docs", watch: [], permissionMode: "bypassPermissions" };
    await invoke("create_thread", create, /allows more/);
    const count = backend.listThreads().length;
    const starting = invoke("create_thread", { ...create, permissionMode: "auto" }, /permissions changed/);
    t.store.updateThread(self, { permissionMode: "plan" });
    await starting;
    expect(backend.listThreads()).toHaveLength(count);
    t.store.updateThread(self, { permissionMode: "auto" });
    const child = JSON.parse(await invoke("create_thread", { ...create, permissionMode: "auto" }));
    expect(t.thread(child.id)?.permissionMode).toBe("auto");
    await checkPrompt(child.id, create.prompt);
    const hiding = { ...create, permissionMode: "auto", hideFromComputers: true };
    await invoke("create_thread", { ...hiding, device: "Other" }, /can't be hidden/);
    const quiet = JSON.parse(await invoke("create_thread", hiding));
    expect([child.id, quiet.id].map(id => t.store.isHiddenFromComputers(id))).toEqual([false, true]);

    const preset = backend.createTemplate({ kind: "role", projectId: project, name: "Research", text: "Cite sources like https://github.com/example/docs/pull/1",
      workspace: "local", permissionMode: "bypassPermissions", model: "claude-haiku-5-5", effort: "high" });
    const discover = await invoke("current_thread", { roleProject: project });
    expect(JSON.parse(discover).roles).toMatchObject([{ roleId: preset.id, name: "Research", projectId: project, permissionMode: "auto" }]);
    expect(discover).not.toContain(preset.text);
    const useRole = { project, prompt: "Review https://github.com/example/app/pull/2", watch: [], roleId: preset.id };
    const beforeRoles = backend.listThreads().length;
    const readThread = t.store.getThread.bind(t.store);
    // Unknown privacy modes from future versions must still fail closed.
    const restrictions = [{ privacy: "private" },
      { privacy: "unknown" as Thread["privacy"] }] as const;
    for (const scope of restrictions) {
      const duringSetup = invoke("create_thread", useRole, /became unavailable/);
      const spy = vi.spyOn(t.store, "getThread").mockImplementation(id => id === self ? { ...readThread(id)!, ...scope } : readThread(id));
      try {
        await duringSetup;
        expect(JSON.parse(await invoke("current_thread", { roleProject: project })).roles).toEqual([]);
        await invoke("create_thread", useRole, /unavailable/);
        expect(backend.listThreads()).toHaveLength(beforeRoles);
      } finally {
        spy.mockRestore();
      }
    }
    await invoke("create_thread", { ...useRole, project: "@no-project" }, /unavailable/);
    await invoke("create_thread", { ...useRole, workspace: "worktree" }, /Conflicting/);
    await invoke("create_thread", { ...useRole, model: "claude-sonnet-5-5" }, /Conflicting role model/);
    await invoke("create_thread", { ...useRole, effort: "low" }, /Conflicting role effort/);
    await invoke("create_thread", { ...useRole, permissionMode: "bypassPermissions" }, /allows more/);
    const firstRole = JSON.parse(await invoke("create_thread", useRole));
    expect(firstRole).toMatchObject({ roleId: preset.id, model: preset.model, permissionMode: "auto", workspace: "local", effort: "high" });
    expect(backend.getEvents(firstRole.id).some(({ event }) => event.kind === "user" && !event.fromUser && event.text.startsWith(`${preset.text}\n\n${useRole.prompt}`))).toBe(true);
    await waitFor(() => !!t.thread(firstRole.id)?.links.length, "role assignment link");
    expect(t.thread(firstRole.id)?.links).toMatchObject([{ ref: "example/app#2", role: "reviewing" }]);
    const paused = JSON.parse(await invoke("create_thread", { ...useRole, prompt: "do not push",
      links: [{ target: "https://github.com/example/app/pull/3", role: "implementing" }] }));
    expect(t.thread(paused.id)?.links).toMatchObject([{ ref: "example/app#3", conflictResolution: { paused: true } }]);
    backend.updateTemplate(preset.id, { permissionMode: "plan" });
    await invoke("create_thread", { ...useRole, permissionMode: "auto" }, /role limit/);
    const secondRole = JSON.parse(await invoke("create_thread", useRole));
    expect(secondRole.id).not.toBe(firstRole.id);
    expect(secondRole.permissionMode).toBe("plan");
    const revoked = invoke("create_thread", useRole, /became unavailable/);
    backend.deleteTemplate(preset.id);
    await revoked;
    await invoke("create_thread", useRole, /unavailable/);
    // Worker model rules refuse and choose alike for both roles and both call paths, never touching permissions.
    await backend.updateSettings({ workerModels: { ...DEFAULT_WORKER_MODELS, enabled: true, allowedModels: ["claude-sonnet-5-6", "claude-opus-5-6"] } });
    const ruled = { ...create, permissionMode: "auto" };
    const beforeRules = backend.listThreads().length;
    await invoke("create_thread", ruled, /pass complexity/);
    await invoke("create_thread", { ...ruled, complexity: "complex", reason: "x", model: "claude-haiku-5-5" }, /isn't one of the models/);
    await invoke("create_thread", { ...ruled, complexity: "complex", reason: "x", effort: "max" }, /not max/);
    const outside = backend.createTemplate({ kind: "role", projectId: project, name: "Haiku", text: "Go.", workspace: "local", permissionMode: null, model: "claude-haiku-5-5", effort: null });
    await invoke("create_thread", { ...useRole, roleId: outside.id, complexity: "simple", reason: "x" }, /isn't one of the models/);
    expect(backend.listThreads()).toHaveLength(beforeRules);
    // These sessions report no plan usage, so a complex task keeps its first choice, the order deciding.
    const ruledChild = JSON.parse(await invoke("create_thread", { ...ruled, complexity: "complex", reason: "A refactor." }));
    expect(ruledChild).toMatchObject({ model: "claude-opus-5-6", effort: "high", permissionMode: "auto", modelChoice: { complexity: "complex", reason: "A refactor.", choice: "complex choice 1 of 1", decision: expect.stringMatching(/hasn't reported plan usage/) } });
    expect(t.thread(ruledChild.id)?.permissionMode).toBe("auto");
    expect(JSON.parse(await invoke("get_usage")).workerModels).toMatchObject({ complex: { now: { model: "claude-opus-5-6", why: expect.stringMatching(/hasn't reported plan usage/) } } });
    await backend.updateSettings({ workerModels: DEFAULT_WORKER_MODELS });
    await invoke("complete_worker", { threadId: child.id, completionToken: "forged", fullyResolved: true }, /No current review/);
    await invoke("rename_thread", { threadId, title: "review" });
    const link = "PRJ-42";
    await invoke("link", { threadId, target: link });
    await invoke("set_link_role", { threadId, link, role: "reviewing" });
    await invoke("unlink", { threadId, link });
    // Only the implementing thread can confirm its own link for an
    // automatic reminder. Neither dispatch path may substitute the target.
    for (const id of [self, threadId]) {
      const ref = "acme/app#87";
      await invoke("link", { threadId: id, target: "https://github.com/acme/app/pull/87", role: "implementing" });
      const key = "ownLink:" + t.store.findLink(id, ref)!.id;
      expect(t.store.getValue(key)).toBe(id === self);
      await invoke("set_link_role", { threadId: id, link: ref, role: "reviewing" });
      await invoke("set_link_role", { threadId: id, link: ref, role: "implementing" });
      expect(t.store.getValue(key)).toBe(id === self);
      await invoke("unlink", { threadId: id, link: ref });
    }
    // Either role reports on a PR another thread worked on, since a coordinator knows its workers' reviews.
    await invoke("record_pr_outcome", { pr: "acme/app#7", reviewRounds: 2 }, /No thread on this computer has worked on/);
    await backend.addLink(threadId, "https://github.com/acme/app/pull/7", "implementing");
    await invoke("record_pr_outcome", { pr: "acme/app#7" }, /reviewRounds, fixes or both/);
    await invoke("record_pr_outcome", { pr: "acme/app#7", reviewRounds: 2, fixes: ["acme/app#3"] });
    expect(t.store["db"].prepare("SELECT review_rounds, fixes FROM prs WHERE pr = 'acme/app#7'").get()).toEqual({ review_rounds: 2, fixes: '["acme/app#3"]' });
    await backend.removeLink(threadId, t.store.findLink(threadId, "acme/app#7")!.id);
    // Either role asks for itself. The user's own threads stop and ask unless they're told or set otherwise.
    const asked = {
      question: "Should old bookings stay listed?", context: "The list is getting long.", recommended: "Keep them", why: "People look them up.", held: "The list's design",
      options: [{ label: "Keep them", consequence: "The list stays long." }, { label: "Hide them", consequence: "They're a click away." }],
    };
    if (role === "ordinary") await invoke("ask_user", asked, /wants this thread to stop and ask/);
    const { itemId: askedId } = JSON.parse(await invoke("ask_user", { ...asked, userRequested: true }));
    await invoke("ask_user", { ...asked, userRequested: true, recommended: "Neither" }, /recommended must be/);
    expect(JSON.parse(await invoke("list_dashboard")).items).toEqual([expect.objectContaining({ itemId: askedId, yours: true, state: "open" })]);
    const image = { source: "tool", number: 1, alt: "Release toolbar" };
    const illustrated = { ...asked, itemId: askedId, image };
    const screenshot = (thread: string) => feedSdk(t.backend, thread, { type: "user", parent_tool_use_id: null, message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "read", content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }] },
    ] } });
    screenshot(other);
    const demo = { title: "Compared exports", text: "CSV.", choices: ["Add CSV export"], experience: { kind: "demo", seconds: 45 }, image };
    await invoke("share_outcome", demo, /No saved image/);
    await invoke("ask_user", illustrated, /No saved image/);
    screenshot(self);
    const status = { question: "saved", options: ["none", "none"] };
    expect(JSON.parse(await invoke("ask_user", illustrated)).images).toEqual(status);
    expect(JSON.parse(await invoke("list_dashboard")).items[0].images).toEqual(status);
    expect(t.store.dashboard.get(askedId)?.images).toEqual([{ file: expect.stringMatching(/^[a-f0-9]{64}\.png$/), alt: image.alt, option: null }]);
    await invoke("close_item", { itemId: askedId, as: "answered-in-chat", note: "Never said" }, /copy the user's own words exactly/);
    await invoke("close_item", { itemId: askedId, as: "withdrawn", note: "Not needed" });
    // Either role describes its own PRs and suggests work. Neither approves or starts anything.
    const note = { pr: "acme/app#7", changed: "The tax line.", tested: "Unit tests.", reviewedHead: "a".repeat(40) };
    await invoke("mark_ready", note, /No thread of yours/);
    await backend.addLink(self, "https://github.com/acme/app/pull/7", "implementing");
    await invoke("mark_ready", { pr: note.pr }, /changed and tested/);
    await invoke("mark_ready", { ...note, reviewedHead: undefined, noCi: true }, /Give reviewedHead/);
    const { itemId } = JSON.parse(await invoke("mark_ready", note));
    // A review counts only once GitHub has that commit with passing checks, or with none and noCi.
    expect(JSON.parse(await invoke("mark_ready", { ...note, noCi: true }))).toEqual({ itemId, pr: note.pr, notListed: "checking GitHub" });
    expect(JSON.parse(await invoke("mark_ready", { pr: note.pr, notReady: "a test is missing" }))).toMatchObject({ itemId });
    const idea = { project, title: "Cache the index", why: "it's read twice", prompt: "Cache it." };
    await invoke("suggest_work", { ...idea, project: "missing" }, /No project is/);
    const suggested = JSON.parse(await invoke("suggest_work", idea));
    const shared = JSON.parse(await invoke("share_outcome", { title: "Compared exports", text: "CSV.", choices: ["Add CSV export"] }));
    expect(JSON.parse(await invoke("share_outcome", demo))).toEqual({ ...shared, image: "saved" });
    // A file works for either, without opening it first.
    writeFileSync(join(t.dir, "plan.png"), Buffer.from("iVBORw0KGgoBAgME", "base64"));
    const byPath = { path: join(t.dir, "plan.png"), alt: "The plan" };
    expect(JSON.parse(await invoke("ask_user", { ...asked, question: "Which plan?", userRequested: true, image: byPath })).images).toEqual(status);
    // Only one its session says it may read.
    const refused = vi.spyOn(backend, "readAsAgent").mockResolvedValue(null);
    await invoke("ask_user", { ...asked, question: "Which plan?", userRequested: true, image: byPath }, /can't confirm that you may read/);
    await invoke("share_outcome", { ...demo, image: byPath }, /can't confirm that you may read/);
    expect(refused).toHaveBeenCalledWith(self, byPath.path, expect.any(Number));
    refused.mockRestore();
    const pictured = JSON.parse(await invoke("list_dashboard")).items.find((i: { question?: string }) => i.question === "Which plan?");
    await invoke("close_item", { itemId: pictured.itemId, as: "withdrawn", note: "Not needed" });
    await invoke("ask_user", { ...asked, question: "Which plan?", userRequested: true, image: { ...byPath, path: join(t.dir, "gone.png") } }, /missing or can't be read/);
    // The screenshot and the plan, each once, though the dashboard has both.
    const { images: earlier } = JSON.parse(await invoke("current_thread", { images: 5 }));
    expect(earlier.map((i: { name: string }) => i.name).sort()).toEqual([demo.image.alt, "The plan"].sort());
    expect(t.store.dashboard.get(shared.itemId)).toMatchObject({ images: t.store.dashboard.get(askedId)?.images, body: { experience: demo.experience } });
    backend.dashboard.organizeOutcome(shared.itemId, 2, "save");
    expect(t.store.dashboard.get(shared.itemId)?.images).toEqual(t.store.dashboard.get(askedId)?.images);
    expect(backend.dashboard.snapshot().items.map(({ id, threadId }) => [id, threadId])).toEqual([[itemId, self], [suggested.itemId, self], [shared.itemId, self]]);
    t.store.updateThread(self, { permissionMode: "plan" });
    const beforeNote = t.store.dashboard.get(itemId);
    await invoke("mark_ready", note, /plan mode/);
    await invoke("close_item", { itemId, as: "withdrawn", note: "Drop the review" }, /Plan mode/);
    expect(t.store.dashboard.get(itemId)).toEqual(beforeNote);
    for (const { id } of backend.dashboard.snapshot().items) backend.dashboard.dismiss(id);
    const beforeCards = backend.listThreads().length;
    const planIdea = JSON.parse(await invoke("suggest_work", { ...idea, title: "Another" }));
    const planResult = JSON.parse(await invoke("share_outcome", { title: "Another", text: "CSV.", choices: ["Add CSV export"] }));
    expect(t.store.dashboard.get(planIdea.itemId)).toMatchObject({ threadId: self, body: { kind: "suggestion" } });
    expect(t.store.dashboard.get(planResult.itemId)).toMatchObject({ threadId: self, body: { kind: "outcome" } });
    expect(backend.listThreads()).toHaveLength(beforeCards);
    expect(backend.getQueue(self).items).toHaveLength(0);
    await invoke("ask_user", { ...asked, userRequested: true }, /native question tool/);
    for (const itemId of [planIdea.itemId, planResult.itemId]) await invoke("close_item", { itemId, as: "withdrawn", note: "Done" });
    t.store.updateThread(self, { permissionMode: "auto" });
    await backend.removeLink(self, t.store.findLink(self, "acme/app#7")!.id);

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
    // Neither role can replace what the user wrote on the dashboard.
    const result = await backend.notes.shareOutcome(threadId, { title: "Result", text: "Done.", choices: ["Add CSV"] });
    expect(backend.dashboardReply(threadId, { target: { outcome: result.id, revision: result.revision }, text: "Dashboard reply" })).toBe("queued");
    const messageId = backend.getQueue(threadId).items.at(-1)!.id;
    const replyRevision = backend["queueRevisions"].get(threadId)!;
    await invoke("edit_queued", { threadId, messageId, revision: replyRevision, text: "replacement" }, /own untouched/);
    // Nor by saying the user asked, as such a message can authorize a merge.
    const byUser = { threadId, messageId, revision: replyRevision, userRequested: true };
    await invoke("edit_queued", { ...byUser, text: "Ship it" }, /only they can change it/);
    expect(t.store.getQueued(messageId)?.text).toContain("Dashboard reply");
    backend.removeQueuedMessage(messageId);
    await invoke("stop_task", { threadId, taskId: "a", toolUseId: "b", confirm: true }, /only your own thread's.*interrupt_thread/);

    const stop = vi.spyOn(t.agents.get(self)!, "stopTask").mockResolvedValue();
    const task = { threadId: self, taskId: "task", toolUseId: "call", confirm: true };
    feedSdk(backend, self, { type: "system", subtype: "task_started", task_id: task.taskId,
      tool_use_id: task.toolUseId, description: "build", task_type: "local_bash", is_backgrounded: true });
    await invoke("stop_task", { ...task, toolUseId: "old" }, /stoppable/);
    expect(stop).not.toHaveBeenCalled();
    await invoke("stop_task", task);
    expect(stop).toHaveBeenCalledExactlyOnceWith(task.taskId);

    const listed = (text: string) => JSON.parse(text).items.map((i: { text: string }) => i.text);
    const added = JSON.parse(await invoke("edit_checklist", { add: ["Start docs once the parser lands"] })).added;
    const secret = backend.editChecklist(other, ["Other coordinator's item"], []).added;
    expect(listed(await invoke("list_checklist"))).toEqual(["Start docs once the parser lands"]);
    expect(JSON.parse(await invoke("list_checklist")).note).toMatch(/^Your own open commitments only\./);
    // Another coordinator's ids are not this caller's to change, and fail like ids that don't exist.
    await invoke("edit_checklist", { remove: [secret[0].id] }, /isn't on your checklist/);
    await invoke("edit_checklist", { update: [{ id: secret[0].id, text: "Mine now" }] }, /isn't on your checklist/);
    await invoke("edit_checklist", { remove: [999_999] }, /isn't on your checklist/);
    expect(backend.listChecklist(other).map(i => i.text)).toEqual(["Other coordinator's item"]);
    await invoke("edit_checklist", {}, /add or update, or ids to remove/);
    expect(JSON.parse(await invoke("edit_checklist", { update: [{ id: added[0].id, text: "Start docs now" }] })))
      .toEqual({ added: [], updated: [{ ...added[0], text: "Start docs now" }], removed: [], total: 1 });
    expect(listed(await invoke("list_checklist"))).toEqual(["Start docs now"]);
    for (const name of ["grant_work_mode", "end_work_mode", "track_work", "list_work", "close_work",
      "list_beads", "show_bead", "link_bead", "change_bead"]) {
      expect(t.session(self).server().tools.map(tool => tool.name)).not.toContain(name);
      const result = await t.session(self).call(name as NimisToolName, { id: "w1", words: "ship docs", mode: "ship" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("no tool");
    }
    backend.sendMessage(self, "ship docs", other);
    await backend.sendQueuedMessage(t.store.listQueue(self)[0].id, "steer");
    const last = () => backend.getEvents(self).filter(e => e.event.kind === "user").at(-1)?.event;
    expect(last()).not.toHaveProperty("fromUser");
    backend.sendUserMessage(self, "ship docs");
    await backend.sendQueuedMessage(t.store.listQueue(self)[0].id, "steer");
    expect(last()).toMatchObject({ fromUser: true });
    await invoke("edit_checklist", { remove: [added[0].id] });
    expect(listed(await invoke("list_checklist"))).toEqual([]);
    t.store.updateThread(self, { permissionMode: "plan" });
    const [planned] = JSON.parse(await invoke("edit_checklist", { add: ["planned"] })).added;
    await invoke("edit_checklist", { update: [{ id: planned.id, text: "Changed" }], remove: [secret[0].id] }, /isn't on your checklist/);
    expect(listed(await invoke("list_checklist"))).toEqual(["planned"]);
    expect(backend.listChecklist(other)).toEqual(secret);
    await invoke("edit_checklist", { remove: [planned.id] });
    expect(listed(await invoke("list_checklist"))).toEqual([]);
    await invoke("snooze_thread", { threadId, minutes: 1 }, /unavailable/);
    await invoke("unsnooze_thread", target, /unavailable/);
    await invoke("notify_user", { message: "test" }, /unavailable/);
    t.store.updateThread(self, { permissionMode: "auto" });
    await invoke("notify_user", { message: "test" }, /phone notifications/);
    await backend.updateSettings({ ntfyTopic: "https://example.invalid/parity" });
    expect(await invoke("notify_user", { message: "test" })).toBe("Sent.");
    expect(t.fetch).toHaveBeenCalled();
    const beforeQuiet = t.fetch.mock.calls.length;
    const clock = (hours: number) => new Date(Date.now() + hours * 3_600_000).toTimeString().slice(0, 5);
    const night = { enabled: true, start: clock(-1), end: clock(1) };
    await backend.updateSettings({ phoneQuietHours: night, alertPreview: false });
    expect(await invoke("notify_user", { message: "held", routine: true })).toMatch(/Queued/);
    expect(t.fetch.mock.calls.length).toBe(beforeQuiet);
    await backend.updateSettings({ phoneQuietHours: { ...night, enabled: false } });
    expect(t.fetch.mock.calls.length).toBe(beforeQuiet + 1);
    expect(JSON.stringify(t.fetch.mock.calls.at(-1))).not.toContain("held");
    await backend.updateSettings({ alertPreview: true });
    if (role === "ordinary") backend.watchThread(other, self, ["needs-input"]);
    const settings = { primaryId: t.assistant, change: { action: "edit", index: 0, text: "Draft" } };
    backend.changeAssistantPreference(0, { action: "add", text: "Existing preference" }, t.home);
    const suggest = (denial?: RegExp) => invoke("propose_assistant_settings", settings, denial);
    for (const primaryId of [t.ordinary, t.home, "unknown"]) {
      expect(await invoke("propose_assistant_settings", { ...settings, primaryId }, /unavailable/)).toBe("Assistant settings unavailable.");
    }
    t.store.updateThread(self, { permissionMode: "plan" });
    await suggest(/unavailable/);
    await invoke("propose_assistant_settings", creation, /unavailable/);
    t.store.updateThread(self, { permissionMode: "auto" });
    for (const scope of restrictions) {
      const restricted = vi.spyOn(t.store, "getThread").mockImplementation(id => id === self ? { ...readThread(id)!, ...scope } : readThread(id));
      try {
        await suggest(/unavailable/);
      } finally {
        restricted.mockRestore();
      }
    }
    expect(backend.pendingApprovals()).toEqual([]);
    expect(backend.getAssistantPreferences(t.home).items).toEqual(["Existing preference"]);
    const cancelled = suggest(/not approved/);
    backend.cancelAssistantSettings(backend.pendingApprovals()[0].id);
    await cancelled;
    const saving = suggest();
    const [settingsCard] = backend.pendingApprovals();
    expect(settingsCard).toMatchObject({ assistantProposal: true, input: {} });
    expect(JSON.stringify(settingsCard)).not.toContain("Existing preference");
    expect(await invoke("get_thread", { threadId: self })).not.toContain("Existing preference");
    for (const allow of [true, false]) {
      expect(() => backend.resolveApproval(settingsCard.id, allow)).toThrow(/Review/);
      expect(() => backend.answerForThread(other, self, settingsCard.id, { allow })).toThrow(/Only the user/);
    }
    expect(() => backend.approveAssistantSettings(settingsCard.id, "Skip review")).toThrow(/pending/);
    expect(backend.reviewAssistantSettings(settingsCard.id)).toMatchObject({
      home: t.home, primaryId: t.assistant, before: "Existing preference", draft: "Draft", index: 0,
    });
    expect(() => backend.approveAssistantSettings(settingsCard.id, " ")).toThrow(/Invalid/);
    await suggest(/Another assistant settings proposal is waiting/);
    backend.approveAssistantSettings(settingsCard.id, " User edit ");
    expect(t.events.filter(e => e.type === "assistant-settings-changed")).toEqual([{ type: "assistant-settings-changed", threadId: t.assistant }]);
    expect(await saving).toBe("User saved assistant settings. Their edits may differ from the proposal.");
    expect(backend.getAssistantPreferences(t.home).items).toEqual(["User edit"]);
    expect(() => backend.approveAssistantSettings(settingsCard.id, "Replay")).toThrow(/pending/);
    const proposal = { role: { projectId: project, name: "Docs", text: "Check docs", permissionMode: "auto" } };
    const propose = (denial?: RegExp) => invoke("propose_worker_role", proposal, denial);
    for (const projectId of [t.home, "unknown"]) {
      expect(await invoke("propose_worker_role", { role: { ...proposal.role, projectId } }, /unavailable/))
        .toBe("Worker role unavailable.");
    }
    await invoke("propose_worker_role", { role: { ...proposal.role, name: "Two\nlines" } }, /single line/);
    const before = backend.listTemplates();
    await decide(propose(/not approved/), false);
    expect(backend.listTemplates()).toEqual(before);
    const creating = propose();
    const getProject = t.store.getProject.bind(t.store);
    const [card] = backend.pendingApprovals();
    expect(card.roleProposal?.draft).toMatchObject(proposal.role);
    const draft = card.roleProposal!.draft;
    const lost = vi.spyOn(t.store, "getProject").mockImplementation(id => id === project ? undefined : getProject(id));
    try {
      expect(() => backend.approveWorkerRole(card.id, { ...draft, projectId: t.project.id })).toThrow(/unavailable/);
    } finally {
      lost.mockRestore();
    }
    expect(() => backend.resolveApproval(card.id, true)).toThrow(/Review/);
    expect(() => backend.answerForThread(other, self, card.id, { allow: true })).toThrow(/Only the user|private/);
    expect(() => backend.approveWorkerRole(card.id, { ...draft, projectId: t.home })).toThrow(/unavailable/);
    expect(() => backend.approveWorkerRole(card.id, { ...draft, name: " " })).toThrow(/name/);
    expect(() => backend.approveWorkerRole(card.id, { ...draft, kind: "template" })).toThrow(/unavailable/);
    t.store.updateThread(self, { permissionMode: "plan" });
    expect(() => backend.approveWorkerRole(card.id, draft)).toThrow(/unavailable/);
    await propose(/unavailable/);
    t.store.updateThread(self, { permissionMode: "auto" });
    for (const scope of restrictions) {
      const spy = vi.spyOn(t.store, "getThread").mockImplementation(id => id === self ? { ...readThread(id)!, ...scope } : readThread(id));
      try {
        expect(() => backend.approveWorkerRole(card.id, draft)).toThrow(/unavailable/);
        await propose(/unavailable/);
      } finally {
        spy.mockRestore();
      }
    }
    expect(backend.listTemplates()).toEqual(before);
    backend.approveWorkerRole(card.id, { ...draft, text: "User edit", permissionMode: "plan" });
    expect(await creating).not.toContain("User edit");
    expect(() => backend.approveWorkerRole(card.id, draft)).toThrow(/no longer/);
    const savedRole = backend.listTemplates().find(t => t.name === "Docs")!;
    expect(savedRole).toMatchObject({ text: "User edit", permissionMode: "plan", projectId: project });
    const editing = invoke("propose_worker_role", { role: {
      replaceRoleId: savedRole.id, name: savedRole.name, projectId: project, text: "Revised instructions",
    } });
    const [edit] = backend.pendingApprovals();
    expect(edit.roleProposal!.draft.permissionMode).toBe("plan");
    // An omitted field in a partial editor submission must not reset the cap either.
    const { permissionMode: _mode, ...partial } = edit.roleProposal!.draft;
    backend.approveWorkerRole(edit.id, partial as typeof draft);
    await editing;
    expect(t.store.getTemplate(savedRole.id)).toMatchObject({ permissionMode: "plan", text: "Revised instructions" });
    const roleReplacement = { role: { ...proposal.role, replaceRoleId: savedRole.id } };
    const otherKind = backend.createTemplate({ ...draft, kind: "template" });
    const hidden = { ...savedRole, id: crypto.randomUUID(), projectId: t.home };
    t.store.saveTemplate(hidden);
    const unchanged = backend.listTemplates();
    for (const replaceRoleId of [hidden.id, otherKind.id, "missing", savedRole.id]) {
      const projectId = replaceRoleId === savedRole.id ? t.project.id : project;
      expect(await invoke("propose_worker_role", { role: { ...proposal.role, projectId, replaceRoleId } }, /unavailable/))
        .toBe("Worker role unavailable.");
    }
    expect(backend.pendingApprovals()).toEqual([]);
    expect(backend.listTemplates()).toEqual(unchanged);
    backend.deleteTemplate(otherKind.id);
    backend.deleteTemplate(hidden.id);
    const stale = invoke("propose_worker_role", roleReplacement, /not approved/);
    const [pendingRole] = backend.pendingApprovals();
    const removed = vi.spyOn(t.store, "getProject").mockImplementation(id => id === project ? undefined : getProject(id));
    try {
      expect(() => backend.approveWorkerRole(pendingRole.id, { ...draft, projectId: t.project.id })).toThrow(/unavailable/);
    } finally {
      removed.mockRestore();
    }
    backend.updateTemplate(savedRole.id, { text: "Newer" });
    expect(() => backend.approveWorkerRole(pendingRole.id, draft)).toThrow(/changed/);
    expect(t.store.getTemplate(savedRole.id)).toMatchObject({ text: "Newer", permissionMode: "plan" });
    await decide(stale, false);
    const replacing = invoke("propose_worker_role", roleReplacement);
    const [review] = backend.pendingApprovals();
    backend.approveWorkerRole(review.id, { ...review.roleProposal!.draft, projectId: t.project.id });
    await replacing;
    expect(t.store.getTemplate(savedRole.id)).toMatchObject({ ...proposal.role, projectId: t.project.id });
    expect(await invoke("current_thread", { roleProject: project })).not.toContain(savedRole.id);
    expect(await invoke("current_thread", { roleProject: t.project.id })).toContain(savedRole.id);
    // Choosing Default in the local editor explicitly clears the cap.
    const clearing = invoke("propose_worker_role", { role: { ...roleReplacement.role, projectId: t.project.id } });
    const [reset] = backend.pendingApprovals();
    backend.approveWorkerRole(reset.id, { ...reset.roleProposal!.draft, permissionMode: null });
    await clearing;
    expect(t.store.getTemplate(savedRole.id)?.permissionMode).toBeNull();
    backend.deleteTemplate(savedRole.id);
    const until = Date.now() + 60_000;
    const snooze = { threadId, until };
    // The request is the decision: no second Nimis card for either role or call path.
    const receipt = JSON.parse(await invoke("snooze_thread", snooze));
    expect(backend.pendingApprovals()).toEqual([]);
    expect(receipt).toMatchObject({ threadId, changed: true, snoozedUntil: new Date(until).toISOString() });
    expect(receipt).not.toHaveProperty("note");
    expect(t.thread(threadId)?.snoozedUntil).toBe(until);
    const sooner = JSON.parse(await invoke("snooze_thread", { threadId, until: until - 30_000 }));
    expect(sooner).toMatchObject({ changed: true, note: "Held updates and paid automatic work may resume sooner." });
    expect(JSON.parse(await invoke("unsnooze_thread", target))).toEqual({ threadId, changed: true, note: "Held updates and paid automatic work may resume.", snoozedUntil: null });
    expect(backend.pendingApprovals()).toEqual([]);
    expect(t.thread(threadId)?.snoozedUntil).toBeNull();
    expect(JSON.parse(await invoke("unsnooze_thread", target)).changed).toBe(false);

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
    const held = { slotId: (await waiting).slotId };
    await decide(invoke("release_slot", held, /approve/), false);
    expect(backend.slots.state().held[0].threadId).toBe(threadId);
    await decide(invoke("release_slot", held), true);
    expect(backend.slots.state().held).toEqual([]);
    const ownSlot = JSON.parse(await invoke("request_slot", { label: "again" }));
    await invoke("release_slot", { slotId: ownSlot.slotId });

    const when = { kind: "cron", cron: "@daily" } as const;
    const input = { projectId: project, name: "test", prompt: "report", threadId: null, workspace: "local",
      model: "claude-haiku-5-5", permissionMode: "auto", effort: "low", when } as const;
    const schedule = { input, requestId: "request" };
    await invoke("preview_schedule", { when });
    backend.updateProject(project, { name: NO_PROJECT });
    const repoTask = JSON.parse(await invoke("create_thread", { project, prompt: "report", workspace: "local", watch: [] }));
    expect(repoTask.project).toBe(project);
    const repoThreads = JSON.parse(await invoke("list_threads", { project: repoTask.project }));
    expect(repoThreads).toContainEqual(expect.objectContaining({ id: repoTask.id, project }));
    const general = { project: NO_PROJECT, prompt: "report", watch: ["finished"] };
    await invoke("create_thread", { ...general, permissionMode: "bypassPermissions" }, /allows more/);
    const childTask = JSON.parse(await invoke("create_thread", general));
    expect(t.thread(childTask.id)).toMatchObject({ projectId: NO_PROJECT, parentId: self, workspace: "local" });
    expect(childTask.project).toBe(NO_PROJECT);
    const generalThreads = JSON.parse(await invoke("list_threads", { project: childTask.project }));
    expect(generalThreads.map((item: { id: string }) => item.id)).toEqual([childTask.id]);
    const globalRole = backend.createTemplate({ ...preset, projectId: null, workspace: "worktree" });
    const [preview] = JSON.parse(await invoke("current_thread", { roleProject: NO_PROJECT })).roles;
    expect(preview).toMatchObject({ roleId: globalRole.id, projectId: null, workspace: "local" });
    const generalWorker = JSON.parse(await invoke("create_thread", { ...useRole, project: NO_PROJECT, roleId: preview.roleId, workspace: preview.workspace }));
    expect(generalWorker.workspace).toBe("local");
    backend.deleteTemplate(globalRole.id);
    const generalSchedule = { ...schedule, requestId: "general", input: { ...input, projectId: NO_PROJECT } };
    // A requested general schedule applies at once, normalized to a local folder.
    const saved = JSON.parse(await invoke("create_schedule", { ...generalSchedule, input: { ...generalSchedule.input, workspace: "worktree" } }));
    expect(backend.pendingApprovals()).toEqual([]);
    expect(backend.listSchedules()[0]).toMatchObject({ projectId: NO_PROJECT, workspace: "local", creatorId: self });
    // Every thread sees every schedule in full; only its owner manages it.
    expect(backend.scheduleTools.listFor(childTask.id, NO_PROJECT)).toEqual([expect.objectContaining({ id: saved.id, managed: false, user: false, prompt: input.prompt })]);
    expect(backend.scheduleTools.listFor(self, NO_PROJECT)[0].managed).toBe(true);
    backend.scheduleTools.deleteFor(self, saved.id, backend.listSchedules()[0].updatedAt);
    await invoke("create_schedule", { ...schedule, input: { ...input, permissionMode: "bypassPermissions" } }, /permissions/);
    expect(backend.listSchedules()).toEqual([]);
    // The assistant's home is never a schedule destination.
    await invoke("create_schedule", { ...schedule, requestId: "home", input: { ...input, projectId: t.home } }, /accessible repository/);
    // After an explicit stop, no schedule change until the next turn.
    const interrupted = (backend as unknown as { interrupted: Set<string> }).interrupted;
    interrupted.add(self);
    await invoke("create_schedule", { ...schedule, requestId: "stopped" }, /unavailable/);
    interrupted.delete(self);
    // Cross-project for both roles, and still no second prompt.
    const created = JSON.parse(await invoke("create_schedule", schedule));
    expect(backend.pendingApprovals()).toEqual([]);
    const revision = (id = created.id) => ({ id, expectedUpdatedAt: backend.listSchedules()[0].updatedAt });
    const beforeRoutes = backend.listSchedules();
    for (const name of ["create_schedule", "update_schedule"] as const) {
      const route = { assistantId: t.home, primaryId: t.assistant, provider: "claude", targetMode: null, delivery: "assistant", condition: "ready" };
      const injected = { ...(name === "create_schedule" ? { ...schedule, requestId: "route" } : revision()), input: { ...input, route } };
      const result = path === "direct" ? await tools.call(name, injected)
        : await tools.server().tools.find(tool => tool.name === name)!.run(injected);
      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({ text: expect.stringMatching(/route/) });
      expect(backend.pendingApprovals()).toEqual([]);
      expect(backend.listSchedules()).toEqual(beforeRoutes);
    }
    expect(JSON.parse(await invoke("list_schedules", { projectId: project })).schedules[0].managed).toBe(true);
    expect(backend.scheduleTools.listFor(other, project)).toEqual([expect.objectContaining({ id: created.id, managed: false, user: false, prompt: input.prompt })]);
    expect(() => backend.scheduleTools.deleteFor(other, created.id, created.updatedAt)).toThrow(/manage/);
    const replacement = { ...input, name: "changed", prompt: "updated report" };
    await invoke("update_schedule", { ...revision(), input: { ...replacement, permissionMode: "bypassPermissions" } }, /permissions/);
    expect(backend.listSchedules()[0]).toMatchObject({ prompt: input.prompt, updatedAt: created.updatedAt });
    await invoke("update_schedule", { ...revision(), input: replacement });
    expect(backend.pendingApprovals()).toEqual([]);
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
    const targetSchedule = JSON.parse(await invoke("create_schedule", {
      ...schedule, requestId: "existing", input: { ...input, threadId: existing },
    }));
    await invoke("settle_thread", { threadId: existing }, /Pending work/);
    expect(t.thread(existing)?.settledAt).toBeNull();
    // An idle target still has a live provider. Dispatch must not race an increase
    // while the stored mode is still within this schedule's permission ceiling.
    const targetRunner = t.agents.get(existing)!;
    const sent = vi.spyOn(targetRunner, "send");
    let confirmMode!: () => void;
    vi.spyOn(targetRunner, "setPermissionMode").mockImplementationOnce(mode =>
      new Promise<typeof mode>(resolve => { confirmMode = () => resolve(mode); }));
    const changingMode = backend.setPermissionMode(existing, "bypassPermissions");
    await invoke("run_schedule_now", revision(targetSchedule.id), /changing permissions/);
    expect(sent).not.toHaveBeenCalled();
    expect(backend.getQueue(existing).items).toHaveLength(0);
    confirmMode();
    await changingMode;
    await invoke("run_schedule_now", revision(targetSchedule.id), /exceeds delegated permissions/);
    await backend.setPermissionMode(existing, "auto");
    await invoke("run_schedule_now", revision(targetSchedule.id));
    await checkPrompt(existing, input.prompt);
    await invoke("delete_schedule", revision(targetSchedule.id));

    const secondSchedule = JSON.parse(await invoke("create_schedule", { ...schedule, requestId: "second" }));
    backend.updateSchedule(secondSchedule.id, { ...input, name: "user edit" });
    // A user edit takes the schedule back from the agent, even with the revision it last saw.
    await invoke("update_schedule", { id: secondSchedule.id, expectedUpdatedAt: secondSchedule.updatedAt, input: replacement }, /manage/);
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
    const question = { question: "Use blue?", header: "Color", multiSelect: false, options: [{label:"Blue",description:"Ocean"},{label:"Red",description:"Fire"}] };
    const response = worker.requestApproval("AskUserQuestion", { questions: [question] }, "question", undefined, signal);
    const answers = { [question.question]: "Blue" };
    const answer = { threadId, approvalId: pendingId(), answers };
    await invoke("answer_question", answer, /Only a thread watching/);
    await invoke("watch_thread", { threadId, events: ["needs-input"] });
    await invoke("answer_question", answer);
    expect(await response).toMatchObject({ allow: true, input: { answers: { [question.question]: `Answer from watching thread ${self}: Blue` } } });
    expect(t.eventKinds(threadId)).not.toContain("user-answer");
    await invoke("unwatch_thread", target);
    // The same for both, whatever repository their project has. Neither reaches the other's.
    for (const permissionMode of ["auto", "plan"] as const) {
      t.store.updateThread(self, { permissionMode });
      const checks = { checks: "octo/demo@main" };
      t.github.setChecks("octo/demo", "refs/heads/main", { oid: "c1", checks: "pending", failed: [], cancelled: [], running: 1 });
      expect(await invoke("watch_thread", checks)).toMatch(/^Watching the checks on octo\/demo@main, now at c1\./);
      expect(JSON.parse(await invoke("current_thread")).watchingChecks).toEqual([{ checks: "octo/demo@main", head: "c1" }]);
      expect(backend.checkWatches.list(other)).toEqual([]);
      await backend.checkWatches.watch(other, checks.checks);
      await invoke("watch_thread", { checks: "octo/demo@gone" }, /no branch or commit/);
      await invoke("watch_thread", { ...checks, threadId }, /checks alone/);
      await invoke("unwatch_thread", { ...checks, threadId }, /threadId or checks/);
      expect(await invoke("unwatch_thread", checks)).toBe("No longer watching those checks.");
      expect(backend.checkWatches.list(self)).toEqual([]);
      expect(backend.checkWatches.list(other)).toHaveLength(1);
      backend.checkWatches.forgetThread(other);
    }
    t.store.updateThread(self, { permissionMode: "auto" });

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
    backend.sendUserMessage(peer, "pause conflict resolution");
    idle();
    expect(t.statusOf(peer)).toBe("idle");
    await invoke("send_message", { ...correction, delivery: "idleOnly", threadId: peer }, /Not sent/);
    expect(backend.pendingApprovals()).toHaveLength(0);

    await invoke("settle_thread", { threadId: child.id }, /Pending work/);
    await invoke("settle_thread", { threadId: child.id, userRequested: true }, /It's working/);
    await invoke("settle_thread", { threadId: self, userRequested: true }, /your own thread without it/);
    await invoke("interrupt_thread", { pauseQueue: true, threadId: child.id });
    await invoke("settle_thread", { threadId: peer });
    await invoke("unsettle_thread", { threadId: peer });
    // Only an explicit user request in the caller's turn settles a thread with an open PR, which stays open.
    const pr = await backend.addLink(peer, "https://github.com/acme/app/pull/77", "implementing");
    t.store.saveLink({ ...pr, dismissed: false, state: "open" });
    await invoke("settle_thread", { threadId: peer }, /Pending work/);
    expect(await invoke("settle_thread", { threadId: peer, userRequested: true })).toBe("Settled.\nLeft as is:\n- PR acme/app#77 is still open.");
    expect(t.thread(peer)?.links.map(l => l.state)).toEqual(["open"]);
    await invoke("unsettle_thread", { threadId: peer });
    // The flag carries the request in any turn, even one the user interrupted.
    await backend.interruptThread(self);
    await invoke("settle_thread", { threadId: peer, userRequested: true });
    expect(t.thread(peer)?.settledAt).not.toBeNull();
    await invoke("unsettle_thread", { threadId: peer });
    expect([...exercised].sort(), "Add backend parity cases for every new MCP tool").toEqual([...NIMIS_TOOL_NAMES].sort());
  });
}

it.each(["ordinary", "assistant"] as const)("applies requested %s snooze timing and wake without a second prompt", async role => {
  let now = Date.now();
  const t = await fixture(() => now);
  const { backend } = t;
  const self = t[role];
  const tools = t.session(self);
  const threadId = await t.start(t.project.id);
  const target = { threadId };
  const snooze = (timing: Record<string, unknown>) => tools.call("snooze_thread", { threadId, ...timing });
  const applied = async (call: ReturnType<typeof snooze>) => {
    const result = await call;
    expect(result.isError, result.content[0].text).toBeFalsy();
    expect(backend.pendingApprovals().filter(a => a.threadId === self)).toEqual([]);
    return JSON.parse(result.content[0].text);
  };
  const year = 525_600 * 60_000;
  for (const timing of [{}, { minutes: 0 }, { minutes: -1 }, { minutes: 0.5 }, { minutes: 525_601 },
    { minutes: 1, until: now + 1 }, { until: now }, { until: now + year + 1 }, { until: Infinity }, { until: "tomorrow" }]) {
    expect((await snooze(timing)).isError).toBe(true);
  }
  const tool = tools.server().tools.find(t => t.name === "snooze_thread")!;
  expect((await tool.run({ threadId, minutes: "1" })).isError).toBe(true);
  expect(t.thread(threadId)?.snoozedUntil).toBeNull();

  // Only a wake or an earlier deadline can resume held work, so only those carry a note.
  const first = await applied(snooze({ minutes: 1 }));
  expect(first).toMatchObject({ threadId, changed: true, snoozedUntil: new Date(now + 60_000).toISOString() });
  expect(first).not.toHaveProperty("note");
  expect(t.thread(threadId)).toMatchObject({ snoozedUntil: now + 60_000, status: "running" });
  const unchanged = await applied(snooze({ minutes: 1 }));
  expect(unchanged).toMatchObject({ changed: false });
  expect(unchanged).not.toHaveProperty("note");
  const later = await applied(snooze({ until: now + year }));
  expect(later).toMatchObject({ changed: true });
  expect(later).not.toHaveProperty("note");
  expect(t.thread(threadId)?.snoozedUntil).toBe(now + year);
  // An earlier deadline is an ordinary requested change that discloses possible spend.
  expect(await applied(snooze({ minutes: 1 }))).toMatchObject({ changed: true, note: "Held updates and paid automatic work may resume sooner." });
  expect(t.thread(threadId)?.snoozedUntil).toBe(now + 60_000);
  now += 59_999;
  backend.wakeSnoozed();
  expect(t.thread(threadId)?.snoozedUntil).toBe(now + 1);
  now++;
  backend.wakeSnoozed();
  expect(t.thread(threadId)).toMatchObject({ snoozedUntil: null, attentionAt: now, status: "running" });
  expect(await applied(tools.call("unsnooze_thread", target))).toEqual({ threadId, changed: false, snoozedUntil: null });

  const abort = new AbortController();
  abort.abort();
  expect((await tools.call("snooze_thread", { threadId, minutes: 1 }, { signal: abort.signal })).isError).toBe(true);
  expect(t.thread(threadId)?.snoozedUntil).toBeNull();

  // The caller's permission limit still bounds the target.
  t.store.updateThread(threadId, { permissionMode: "bypassPermissions" });
  expect((await snooze({ minutes: 2 })).isError).toBe(true);
  expect(t.thread(threadId)?.snoozedUntil).toBeNull();
  backend.snoozeThread(threadId, 5);
  expect((await tools.call("unsnooze_thread", target)).isError).toBe(true);
  expect(t.thread(threadId)?.snoozedUntil).not.toBeNull();
  backend.unsnoozeThread(threadId);
  t.store.updateThread(threadId, { permissionMode: "auto" });

  // Waiting approvals stay with the user, and a wake can resume held work.
  const pending = t.sessions.get(threadId)!.requestApproval("Bash", {}, "test", undefined, new AbortController().signal);
  const [unanswered] = backend.pendingApprovals();
  await applied(snooze({ minutes: 5 }));
  expect(t.thread(threadId)?.snoozedUntil).toBe(now + 300_000);
  expect(backend.pendingApprovals()).toEqual([unanswered]);
  expect(t.statusOf(threadId)).toBe("awaiting-approval");
  await applied(tools.call("unsnooze_thread", target));
  expect(t.thread(threadId)?.snoozedUntil).toBeNull();
  expect(backend.pendingApprovals()).toEqual([unanswered]);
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
  void t.sessions.get(worker)!.requestApproval("Bash", { command: "git push" }, "toolu_rule", undefined, signal, undefined, null, "rule");
  void t.sessions.get(worker)!.requestApproval("Bash", { command: "cat ~/.ssh/config" }, "toolu_sandbox", undefined, signal, undefined, null, true);
  await waitFor(() => backend.pendingApprovals().filter(a => a.threadId === worker).length === 3, "all approvals");
  const [plain, rule, sandbox] = backend.pendingApprovals().filter(a => a.threadId === worker);
  const listed = async () => JSON.parse((await tools.call("get_thread", { threadId: worker })).content[0].text).waitingFor;
  const answer = (approvalId: string, allow: boolean, userRequested?: boolean) => tools.call("answer_approval", { threadId: worker, approvalId, allow, userRequested });

  // Not watching: none, and answer_approval agrees.
  for (const item of await listed()) expect(item).toMatchObject({ canAllow: false, whyNot: expect.stringMatching(/needs-input/) });
  expect((await answer(plain.id, true)).isError).toBe(true);
  backend.watchThread(self, worker, ["needs-input"]);
  expect(await listed()).toEqual([
    expect.objectContaining({ approvalId: plain.id, canAllow: true }),
    expect.objectContaining({ approvalId: rule.id, canAllow: false, whyNot: expect.stringMatching(/Only the user can allow this: the user's own ask rules.*pass userRequested/) }),
    expect.objectContaining({ approvalId: sandbox.id, canAllow: false, whyNot: expect.stringMatching(/beyond the thread's sandbox/) }),
  ]);
  expect((await answer(rule.id, true)).isError).toBe(true);
  expect(backend.pendingApprovals().some(a => a.id === rule.id)).toBe(true);
  // The user's request reaches their own rules, never a sandbox change.
  expect((await answer(sandbox.id, true, true)).isError).toBe(true);
  expect(backend.pendingApprovals().some(a => a.id === sandbox.id)).toBe(true);
  expect((await answer(rule.id, true, true)).isError).toBeFalsy();
  expect((await answer(sandbox.id, false)).isError).toBeFalsy();
  expect((await answer(plain.id, true)).isError).toBeFalsy();
  expect(backend.pendingApprovals().filter(a => a.threadId === worker)).toEqual([]);
});

it.each(["ordinary", "assistant"] as const)("respects %s caller state and target scope for requested snoozes", async role => {
  const t = await fixture();
  const { backend } = t;
  const self = t[role];
  const tools = t.session(self);
  const threadId = await t.start(t.project.id);
  const snooze = () => tools.call("snooze_thread", { threadId, minutes: 10 });
  const wake = () => tools.call("unsnooze_thread", { threadId });
  // No Nimis card for a watcher to answer, and linked PRs need no extra step.
  if (role === "ordinary") backend.watchThread(t.assistant, self, ["needs-input"]);
  await backend.addLink(threadId, "https://github.com/acme/app/pull/17", "implementing");
  expect((await snooze()).isError).toBeFalsy();
  expect(backend.pendingApprovals()).toHaveLength(0);
  expect((await wake()).isError).toBeFalsy();
  expect(t.thread(threadId)?.snoozedUntil).toBeNull();

  const blocked = async () => {
    expect((await snooze()).isError).toBe(true);
    expect((await wake()).isError).toBe(true);
    expect(backend.pendingApprovals()).toHaveLength(0);
  };
  expect((await tools.call("snooze_thread", { threadId: self, minutes: 10 })).isError).toBeFalsy();
  // A snoozed caller is not awake.
  await blocked();
  expect(t.thread(self)?.snoozedUntil).not.toBeNull();
  backend.unsnoozeThread(self);
  feedSdk(backend, self, { type: "result", subtype: "success", is_error: false });
  expect(t.statusOf(self)).toBe("idle");
  feedSdk(backend, self, { type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: "Background result" }] } });
  expect(t.statusOf(self)).toBe("running");
  // Background output is not a turn the request belongs to.
  await blocked();
});

it.each(["ordinary", "assistant"] as const)("snoozes across projects for %s and rejects deleted or removed targets", async role => {
  const t = await fixture();
  const session = t.session(t[role]);
  const peer = t.session(t[role === "ordinary" ? "assistant" : "ordinary"]);
  const both = async (threadId: string, ok: boolean) => {
    expect(!!(await session.call("snooze_thread", { threadId, minutes: 1 })).isError).toBe(!ok);
    expect(!!(await peer.call("unsnooze_thread", { threadId })).isError).toBe(!ok);
  };
  const threadId = await t.start(t.project.id);
  feedSdk(t.backend, threadId, { type: "result", subtype: "success", is_error: false });
  await t.backend.deleteThread(threadId, false);
  await both(threadId, false);
  const project = await t.backend.addProject(makeClone(t.dir).clone);
  const other = await t.start(project.id);
  expect(!!(await session.call("snooze_thread", { threadId: other, minutes: 1 })).isError).toBe(false);
  expect(t.thread(other)?.snoozedUntil).toEqual(expect.any(Number));
  expect(!!(await peer.call("unsnooze_thread", { threadId: other })).isError).toBe(false);
  expect(t.thread(other)?.snoozedUntil).toBeNull();
  t.backend.editChecklist(other, ["Docs"], []);
  const before = t.events.length;
  await t.backend.removeProject(project.id);
  expect(t.store.listChecklist(other)).toEqual([]);
  expect(t.events.slice(before)).toContainEqual({ type: "assignments-changed" });
  await both(other, false);
});

for (const path of ["server", "direct"] as const)
  it.each(["ordinary", "assistant"] as const)(`${path} applies requested snoozes in every allowed mode for %s`, async role => {
    const t = await fixture();
    const self = t[role];
    const threadId = await t.start(t.project.id);
    const session = t.session(self);
    const call = async (name: "snooze_thread" | "unsnooze_thread", args: Record<string, unknown>) => {
      const tool = session.server().tools.find(tool => tool.name === name)!;
      return path === "direct" ? session.call(name, args) : tool.run(z.object(tool.shape).parse(args));
    };
    for (const mode of ["auto", "bypassPermissions"] as const) {
      t.store.updateThread(self, { permissionMode: mode });
      t.store.updateThread(threadId, { permissionMode: "auto" });
      const snoozed = await call("snooze_thread", { threadId, minutes: 10 });
      expect(snoozed.isError, JSON.stringify(snoozed.content)).toBeFalsy();
      expect(t.thread(threadId)?.snoozedUntil).toEqual(expect.any(Number));
      const woken = await call("unsnooze_thread", { threadId });
      expect(woken.isError, JSON.stringify(woken.content)).toBeFalsy();
      expect(t.thread(threadId)?.snoozedUntil).toBeNull();
      expect(t.backend.pendingApprovals()).toHaveLength(0);
    }
    // After an explicit user stop, no snooze or wake until the next turn.
    const interrupted = (t.backend as unknown as { interrupted: Set<string> }).interrupted;
    interrupted.add(self);
    expect(JSON.stringify((await call("snooze_thread", { threadId, minutes: 10 })).content)).toMatch(/unavailable/);
    t.backend.snoozeThread(threadId, 5);
    expect(JSON.stringify((await call("unsnooze_thread", { threadId })).content)).toMatch(/unavailable/);
    expect(t.thread(threadId)?.snoozedUntil).not.toBeNull();
    interrupted.delete(self);
    t.backend.unsnoozeThread(threadId);
    // A delegated worker snoozes and wakes a sibling the same way.
    const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "Help", workspace: "local", permissionMode: "auto" }, self);
    await waitFor(() => t.sessions.has(worker.id), "worker");
    const delegated = t.session(worker.id);
    const workerCall = async (name: "snooze_thread" | "unsnooze_thread", args: Record<string, unknown>) => {
      const tool = delegated.server().tools.find(tool => tool.name === name)!;
      return path === "direct" ? delegated.call(name, args) : tool.run(z.object(tool.shape).parse(args));
    };
    t.store.updateThread(worker.id, { permissionMode: "auto" });
    expect((await workerCall("snooze_thread", { threadId, minutes: 10 })).isError).toBeFalsy();
    expect(t.thread(threadId)?.snoozedUntil).toEqual(expect.any(Number));
    expect((await workerCall("unsnooze_thread", { threadId })).isError).toBeFalsy();
    expect(t.thread(threadId)?.snoozedUntil).toBeNull();
    expect(t.backend.pendingApprovals()).toHaveLength(0);
    t.store.updateThread(self, { permissionMode: "plan" });
    expect((await call("snooze_thread", { threadId, minutes: 10 })).isError).toBe(true);
    t.backend.snoozeThread(threadId, 5);
    expect((await call("unsnooze_thread", { threadId })).isError).toBe(true);
    expect(t.thread(threadId)?.snoozedUntil).not.toBeNull();
  });

for (const dispatch of ["direct", "server"])
  for (const role of ["ordinary", "assistant"] as const) {
    it(`paired work enforces ownership and steering for ${role} via ${dispatch}`, async () => {
      const t = await fixture(),
        other = await fixture();
      const { x: a, y: b } = await legacyPair(t, other);
      const owner = t[role];
      async function inspect(caller = owner) {
        const session = t.session(caller);
        const tool = session.server().tools.find(s => s.name === "desktop_work")!;
        const result = dispatch === "direct" ? await session.call("desktop_work", {}) : await tool.run({});
        expect(result.isError).toBeFalsy();
        if (result.content[0].type !== "text") throw new Error("Expected desktop metadata");
        const text = result.content[0].text;
        expect(text).not.toContain(other.assistant);
        expect(text).not.toContain(a.state().directory?.grant ?? "no-grant");
        return JSON.parse(text);
      }
      for (const access of ["off", "view", "control"] as const) {
        await b.ui({ op: "sharing", trustId: b.state().trustId!, access });
        await a.poll();
        expect(!!a.state().directory).toBe(access !== "off");
        const scope = await inspect();
        expect(scope.directory).toBeUndefined();
        expect(scope.sharing).toBeUndefined();
        expect(scope.jobs).toEqual([]);
      }
      a.transport = (_, ...args) => b.receive(...args);
      b.transport = (_, ...args) => a.receive(...args);
      await a.poll();
      expect(a.state().group).toBe(true);
      expect((await inspect()).peers[0]).not.toHaveProperty("directory");
      async function send(action: string, options: Record<string, unknown>, caller = owner) {
        const args = { action, request: crypto.randomUUID(), device: b.state().id, ...options };
        const session = t.session(caller);
        const tool = session.server().tools.find((s) => s.name === "manage_desktop_work")!;
        const result =
          dispatch === "direct" ? await session.call("manage_desktop_work", args) : await tool.run(args);
        // Only a requested takeover reports itself.
        if (!result.isError) expect(JSON.stringify(result.content).includes("this made your thread the active assignment's lead")).toBe(action === "start" && options.userRequested === true);
        return result.isError ?? false;
      }
      const id = crypto.randomUUID();
      const start = { request: id, text: "Check behavior", reason: "Explicit desktop", project: other.project.id };
      t.store.updateThread(owner, { permissionMode: "plan" });
      expect(await send("start", start)).toBe(true);
      t.store.updateThread(owner, { permissionMode: "auto" });
      expect(await send("start", start)).toBe(false);
      t.store.updateThread(owner, { permissionMode: "plan" });
      await a.poll();
      expect(a.state().jobs[0].status).toBe("blocked");
      t.store.updateThread(owner, { permissionMode: "auto" });
      expect(await send("start", { ...start, request: crypto.randomUUID() })).toBe(false);
      expect(a.state().jobs).toHaveLength(1);
      await a.poll();
      const worker = other.backend.listThreads().find((w) => w.workspace === "worktree")!;
      await waitFor(() => other.sessions.has(worker.id), "remote worker");
      const nested = other.session(worker.id);
      const child = { project: other.project.id, prompt: "nested", workspace: "worktree", watch: ["finished"] };
      const create = nested.server().tools.find((tool) => tool.name === "create_thread")!;
      const denied =
        dispatch === "direct" ? await nested.call("create_thread", child) : await create.run(z.object(create.shape).parse(child));
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied.content)).toMatch(/cannot delegate again/);

      const projectTool = nested.server().tools.find(tool => tool.name === "manage_project")!;
      for (const change of [{ action: "update", setupScript: "echo remote" }, { action: "remove" }]) {
        const args = { projectId: other.project.id, userRequested: true, change };
        const result = dispatch === "direct" ? await nested.call("manage_project", args) : await projectTool.run(args);
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toMatch(/local session/);
        expect(other.backend.listProjects().find(p => p.id === other.project.id)?.setupScript).toBe(other.project.setupScript);
      }
      const settingsTool = nested.server().tools.find(tool => tool.name === "propose_assistant_settings")!;
      const settingsArgs = { primaryId: other.assistant, change: { action: "add", text: "Draft" } };
      const deniedSettings = dispatch === "direct" ? await nested.call("propose_assistant_settings", settingsArgs) : await settingsTool.run(settingsArgs);
      expect(deniedSettings.isError).toBe(true);
      const hostRole = other.backend.createTemplate({ kind: "role", name: "Host role", text: "Host instructions",
        projectId: other.project.id, workspace: "worktree", permissionMode: null, model: null, effort: null });
      const propose = nested.server().tools.find(tool => tool.name === "propose_worker_role")!;
      const args = { role: { name: "Draft", text: "Instructions", projectId: null } };
      const proposal = dispatch === "direct" ? await nested.call("propose_worker_role", args) : await propose.run(args);
      expect(proposal.isError).toBe(true);
      expect(other.backend.pendingApprovals()).toEqual([]);
      const roleQuery = { roleProject: other.project.id };
      const current = nested.server().tools.find(tool => tool.name === "current_thread")!;
      const discovery = dispatch === "direct" ? await nested.call("current_thread", roleQuery) : await current.run(z.object(current.shape).parse(roleQuery));
      expect(discovery.isError).toBeFalsy();
      if (discovery.content[0].type !== "text") throw new Error("Expected thread metadata");
      expect(JSON.parse(discovery.content[0].text).roles).toEqual([]);
      const count = other.backend.listThreads().length;
      const withRole = { ...child, project: other.project.id, roleId: hostRole.id };
      const blocked = dispatch === "direct" ? await nested.call("create_thread", withRole) : await create.run(z.object(create.shape).parse(withRole));
      expect(blocked.isError).toBe(true);
      expect(JSON.stringify(blocked.content)).toMatch(/role unavailable/);
      expect(other.backend.listThreads()).toHaveLength(count);

      await a.poll();
      expect((await inspect()).jobs[0]).toMatchObject({ id, thread: worker.id, activity: { decisions: 0, tasks: 0 } });
      const alternate = role === "assistant" ? t.ordinary : t.assistant;
      expect((await inspect(alternate)).jobs).toEqual([]);
      expect(await send("start", { ...start, request: crypto.randomUUID() }, alternate)).toBe(true);
      expect(await send("start", { ...start, request: crypto.randomUUID(), userRequested: true, assignmentId: crypto.randomUUID() }, alternate)).toBe(true);
      expect((await inspect()).jobs[0]).toMatchObject({ id, thread: worker.id });
      expect(a.state().jobs).toHaveLength(1);
      const takeover = () => ({ ...start, id, userRequested: true, request: crypto.randomUUID() });
      expect(await send("start", takeover(), alternate)).toBe(false);
      expect((await inspect(alternate)).jobs[0]).toMatchObject({ id, thread: worker.id });
      expect(await send("start", takeover())).toBe(false);
      expect(a.state().jobs).toHaveLength(1);
      expect(await send("steer", { id, text: "/compact" })).toBe(true);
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
      other.store.updateThread(worker.id, { permissionMode: "bypassPermissions" });
      expect(other.store.listQueue(worker.id)).toHaveLength(0);
      other.store.updateThread(worker.id, { permissionMode: "auto" });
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
      t.store.updateThread(owner, { permissionMode: "auto" });
      expect(await send("stop", { id })).toBe(false);
      t.store.updateThread(owner, { permissionMode: "plan" });
      await a.poll();
      expect(a.state().jobs[0].status).toBe("blocked");
      expect(other.backend.getThread(worker.id)?.status).toBe("running");
      t.store.updateThread(owner, { permissionMode: "auto" });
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

it.each(["ordinary", "assistant"] as const)("keeps the %s target PR on deferred delivery", async role => {
  const t = await fixture();
  const id = t[role];
  const worker = await t.start(t.project.id);
  for (const number of [12, 13]) await t.assign(id, "acme/app#" + number, worker);
  feedSdk(t.backend, worker, { type: "result", subtype: "success", is_error: false });
  t.backend.snoozeThread(worker, 60);
  const dispatch = vi.spyOn(t.agents.get(worker)!, "send");
  const result = await t.session(id).call("send_message", { threadId: worker, delivery: "idleOnly",
    text: "Check scope", pr: "acme/app#13", userRequested: true });
  expect(result.isError, result.content[0].text).toBeFalsy();
  expect(t.backend.getQueue(worker).items[0].text).toContain("Target PR: acme/app#13");
  const { messageId, revision } = JSON.parse(result.content[0].text);
  const edited = await t.session(id).call("edit_queued", { threadId: worker, messageId, revision, text: "Updated scope" });
  expect(edited.isError, edited.content[0].text).toBeFalsy();
  t.backend.unsnoozeThread(worker);
  await waitFor(() => dispatch.mock.calls.length === 1, "wake");
  expect(dispatch.mock.calls[0][0].text).toContain("Target PR: acme/app#13\nUpdated scope");
});

it.each(["ordinary", "assistant"] as const)("scopes %s idle delivery to a shared worker's assigned PR", async role => {
  const t = await fixture();
  const id = t[role];
  const worker = await t.start(t.project.id);
  for (const number of [12, 13]) await t.assign(id, "acme/app#" + number, worker);
  feedSdk(t.backend, worker, { type: "result", subtype: "success", is_error: false });
  const dispatch = vi.spyOn(t.agents.get(worker)!, "send");
  const send = (pr: string) => t.session(id).call("send_message", { threadId: worker, delivery: "idleOnly", text: "Check scope", pr });
  expect((await send("acme/app#14")).isError).toBe(true);
  expect(dispatch).not.toHaveBeenCalled();
  expect((await send("acme/app#13")).isError).toBeFalsy();
  expect(dispatch.mock.calls[0][0].origin).toContain("Target PR: acme/app#13");
});

it.each(["ordinary", "assistant"] as const)("records a direct %s answer exactly once as history", async role => {
  const t = await fixture();
  const id = t[role];
  const question = "Ship acme/app#12?";
  const answer = "Hold acme/app#12";
  const result = t.sessions.get(id)!.requestApproval("AskUserQuestion", { questions: [{
    question, header: "Choice", multiSelect: false, options: [
      { label: answer, description: "Wait" }, { label: "Other", description: "Discuss" },
    ],
  }] }, "question", undefined, new AbortController().signal);
  const approval = t.backend.pendingApprovals()[0].id;
  const respond = () => t.backend.answerQuestion(approval, { [question]: answer });
  respond();
  expect(await result).toMatchObject({ allow: true, input: { answers: { [question]: answer } } });
  expect(respond).toThrow();
  expect(t.backend.getEvents(id).map(e => e.event).filter(e => e.kind === "user-answer")).toEqual([
    { kind: "user-answer", uuid: approval, choices: [{ question, answer }] },
  ]);
});

it("lets a running general Codex task schedule itself and queues busy runs", async () => {
  let now = Date.now();
  const t = await fixture(() => now);
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const { id } = await t.backend.createThread({ projectId: NO_PROJECT, provider: "codex", prompt: "hello", workspace: "local", permissionMode: "auto" });
  await waitFor(() => t.sessions.has(id), "Codex session");
  const input = { projectId: NO_PROJECT, name: "task", prompt: "report", threadId: id, workspace: "local",
    model: t.thread(id)!.model, permissionMode: "auto", effort: "low", when: { kind: "cron", cron: "@daily" } };
  const result = await t.session(id).call("create_schedule", { requestId: "self", input });
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  expect(t.backend.pendingApprovals()).toEqual([]);
  const schedule = () => t.backend.listSchedules()[0];
  now = schedule().nextRunAt!;
  await t.backend.runDueSchedules();
  expect(schedule().lastError).toBeNull();
  expect(t.backend.getQueue(id).items).toMatchObject([{ text: input.prompt }]);
  feedSdk(t.backend, id, { type: "result", subtype: "success", is_error: false });
  now = schedule().nextRunAt!;
  await t.backend.runDueSchedules();
  expect(schedule()).toMatchObject({ creatorId: id, lastThreadId: id, lastError: null });
  expect(t.backend.getEvents(id).filter(e => e.event.kind === "user").at(-1)?.event).toMatchObject({ text: input.prompt });
});

it("inherits a general task destination and applies requested general schedules without a second prompt", async () => {
  const t = await fixture();
  const self = await t.start(NO_PROJECT);
  const child = { prompt: "report", workspace: "local", watch: [] };
  const create = async (id: string) => t.session(id).call("create_thread", child);
  expect((await create(t.assistant)).isError).toBe(true);
  expect(t.thread(JSON.parse((await create(t.ordinary)).content[0].text).id)?.projectId).toBe(t.project.id);
  expect(t.thread(JSON.parse((await create(self)).content[0].text).id)?.projectId).toBe(NO_PROJECT);
  const input = { projectId: NO_PROJECT, name: "task", prompt: "report", threadId: null, workspace: "worktree",
    model: "claude-haiku-5-5", permissionMode: "auto", effort: "low", when: { kind: "cron", cron: "@daily" } } as const;
  for (const action of ["create_schedule", "update_schedule"] as const) {
    const previous = t.backend.listSchedules()[0];
    const args = previous ? { id: previous.id, expectedUpdatedAt: previous.updatedAt, input: { ...input, name: "changed" } } : { requestId: "first", input };
    // The provider's own prompt stays with the user; Nimis adds no card after it.
    const asked = t.sessions.get(self)!.requestApproval("mcp__nimis__" + action, args,
      "call", undefined, new AbortController().signal, undefined, null, false);
    const [provider] = t.backend.pendingApprovals();
    expect(provider.toolName).toBe("mcp__nimis__" + action);
    t.backend.resolveApproval(provider.id, false);
    expect(await asked).toMatchObject({ allow: false });
    const result = await t.session(self).call(action, args);
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    expect(t.backend.pendingApprovals()).toEqual([]);
    expect(t.backend.listSchedules()[0]).toMatchObject({ projectId: NO_PROJECT, workspace: "local", name: args.input.name });
  }
});

for (const dispatch of ["direct", "server"])
  for (const role of ["ordinary", "assistant"] as const) {
    it(`keeps human takeover private for a reverse paired assignment by ${role} via ${dispatch}`, async () => {
      const host = await fixture(), lead = await fixture();
      const a = host.backend.desktops, b = lead.backend.desktops;
      for (const t of [host, lead]) t.store.setSetting("remoteAccess", { enabled: true });
      a.transport = (_, ...args) => b.receive(...args);
      b.transport = (_, ...args) => a.receive(...args);
      const { invite } = await a.ui({ op: "invite", local: "https://a.demo.ts.net", remote: "https://b.demo.ts.net" });
      await b.ui({ op: "pair", invite: invite! });
      await a.ui({ op: "approve", fingerprint: a.state().pending!.fingerprint });
      await b.poll();
      const session = lead.session(lead[role]);
      const call = async (name: "desktop_work" | "manage_desktop_work", args: Record<string, unknown>) => {
        const tool = session.server().tools.find(t => t.name === name)!;
        const result = dispatch === "direct" ? await session.call(name, args) : await tool.run(z.object(tool.shape).parse(args));
        expect(result.isError).toBeFalsy();
        if (result.content[0].type !== "text") throw new Error("Missing tool reply");
        return result.content[0].text;
      };
      const request = crypto.randomUUID(), device = a.state().id;
      await call("manage_desktop_work", { action: "start", request, device, project: host.project.id, reason: "Use host", text: "Review" });
      await b.poll();
      const { id } = host.backend.listThreads().find(t => t.workspace === "worktree")!;
      await waitFor(() => host.sessions.has(id), "worker");
      for (const ambient of [true, false]) feedSdk(host.backend, id, {
        type: "system", subtype: "task_started", task_id: String(ambient), description: "private task", task_type: "local_agent", ambient,
      });
      const pending = host.sessions.get(id)!.requestApproval("Bash", { command: "echo private" }, "tool", undefined, new AbortController().signal);
      await b.poll();
      b.remember("private/history", a.state().id);
      expect(b.state().lastUsed?.["private/history"]).toBe(a.state().id);
      const metadata = await call("desktop_work", {});
      expect(JSON.parse(metadata)).not.toHaveProperty("lastUsed");
      expect(JSON.parse(metadata).peers[0]).not.toHaveProperty("jobs");
      expect(JSON.parse(metadata).jobs[0].activity).toMatchObject({ tasks: 1, decisions: 1 });
      expect(metadata).not.toContain("private");
      const { directory, trustId } = b.state();
      await b.ui({ op: "human", trustId: trustId!, grant: directory!.grant, device, method: "resolveApproval",
        args: [directory!.approvals.find(r => r.threadId === id)!.id, true] });
      await pending;
      const target = { op: "thread", device, trustId: trustId!, grant: directory!.grant } as const;
      const { conversation } = await b.ui({ ...target, request: { kind: "read", id, after: 0 } });
      await b.ui({ ...target, request: { kind: "steer", operation: crypto.randomUUID(), revision: conversation!.revision, id, text: "private follow-up" } });
      await call("manage_desktop_work", { action: "stop", id: request, device, request: crypto.randomUUID() });
      await b.poll();
      expect(b.state().jobs[0].error).toMatch(/Worker permissions changed/);
      expect(host.statusOf(id)).toBe("running");
      await b.poll();
      const after = await call("desktop_work", {});
      expect(JSON.parse(after).jobs[0]).toMatchObject({ status: "unavailable" });
      expect(after).not.toContain("private");
      expect(JSON.parse(after).jobs[0].activity).toBeUndefined();
    });
  }

for (const path of ["server", "direct"] as const) {
  it.each(["ordinary", "assistant"] as const)(`${path} reviews assistant follow-ups locally for %s without granting schedule control`, async role => {
    let now = Date.now();
    const t = await fixture(() => now);
    const { backend, project, store } = t;
    const self = t[role];
    const owner = await backend.createAssistant({ permissionMode: "auto", profile: { name: "Owner", instructions: "" } });
    const worker = backend.createTemplate({ kind: "role", projectId: project.id, name: "Summary", text: "Summarize changes.",
      workspace: null, permissionMode: null, effort: null, model: null });
    const mcp = t.session(self);
    const tool = mcp.server().tools.find(tool => tool.name === "propose_assistant_settings")!;
    const change = { action: "followUp", projectId: project.id, name: "Proposal", prompt: "Original",
      when: { kind: "cron", cron: "@daily" }, workspace: "local", delivery: "assistant", threadId: null, condition: "ready" };
    const propose = (extra = {}, primaryId: string | null = owner.id) => {
      const args = { primaryId, change: { ...change, ...extra } };
      return path === "direct" ? mcp.call("propose_assistant_settings", args) : tool.run(args);
    };
    for (const extra of [{ route: {} }, { grants: [] }, { permissionMode: "bypassPermissions" }, { when: { kind: "cron", cron: "?" } },
      { name: "hidden\nline" }, { when: { kind: "cron", cron: "0 9\n* * *" } },
      { projectId: owner.projectId }, { threadId: t.assistant }, { condition: "attention" }, { delivery: "thread" },
      { delivery: "worker" }, { roleId: worker.id }, { delivery: "worker", roleId: "missing" }]) {
      expect((await propose(extra)).isError).toBe(true);
    }
    expect((await propose({}, null)).isError).toBe(true);
    expect(backend.pendingApprovals()).toEqual([]);
    const edited = { prompt: "Local edit", name: "Hourly", when: { kind: "cron", cron: "@hourly" } };
    const save = (id: string, extra = {}) => backend.approveAssistantSettings(id, JSON.stringify({ ...edited, ...extra }));
    const watcher = await t.start(project.id);
    if (role === "ordinary") backend.watchThread(watcher, self, ["needs-input"]);
    const blocked = backend.createTemplate({ ...worker, name: "Invalid startup", text: "/clear" });
    expect((await propose({ delivery: "worker", roleId: blocked.id })).isError).toBe(true);
    const cancelled = propose({ threadId: watcher, when: { kind: "idle" }, delivery: "thread", condition: "attention" });
    const [card] = backend.pendingApprovals();
    expect(card.input).toEqual({});
    expect(() => save(card.id)).toThrow(/pending/);
    expect(() => backend.resolveApproval(card.id, true)).toThrow(/Review/);
    expect(() => backend.answerForThread(watcher, self, card.id, { allow: true })).toThrow(/Only the user|private/);
    expect(backend.reviewAssistantSettings(card.id)).toMatchObject({ watched: { title: store.getThread(watcher)?.title },
      input: { threadId: watcher, route: { delivery: "thread", condition: "attention" } } });
    store.updateProject(project.id, { setupScript: "unrelated" });
    expect(() => save(card.id)).toThrow(/Invalid/);
    backend.cancelAssistantSettings(card.id);
    expect((await cancelled).isError).toBe(true);
    expect(backend.listSchedules()).toEqual([]);
    const pending = propose();
    const [request] = backend.pendingApprovals();
    expect(backend.reviewAssistantSettings(request.id)).toMatchObject({ home: owner.projectId, primaryId: owner.id,
      project: project.name, browser: "home", input: { prompt: "Original", permissionMode: owner.permissionMode } });
    expect(() => save(request.id, { roleId: worker.id })).toThrow(/Invalid/);
    expect(() => save(request.id, { when: { kind: "cron", cron: "?" } })).toThrow();
    expect(backend.listSchedules()).toEqual([]);
    await save(request.id);
    const result = await pending;
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result)).not.toContain("Local edit");
    expect(() => save(request.id)).toThrow(/pending/);
    const [saved] = backend.listSchedules();
    expect(saved).toMatchObject({ ...edited, route: { primaryId: owner.id, assistantId: owner.projectId, delivery: "assistant" } });
    expect(backend.scheduleTools.listFor(self, project.id)).toEqual([expect.objectContaining({ id: saved.id, managed: false, user: true, prompt: saved.prompt, primaryId: owner.id })]);
    expect(() => backend.scheduleTools.pauseFor(self, saved.id, saved.updatedAt, true)).toThrow(/userRequested/);
    now = saved.nextRunAt!;
    await backend.runDueSchedules();
    expect(backend.getEvents(owner.id).some(e => e.event.kind === "user" && e.event.text.includes("Local edit"))).toBe(true);
    expect(backend.listSchedules()[0].nextRunAt).toBeGreaterThan(now);
    // Older assistant rows can lack a model. Preview the same configured fallback as createThread.
    store.updateThread(owner.id, { model: null });
    await backend.updateSettings({ defaultModel: PROVIDERS.claude.utilityModel });
    const fresh = propose({ delivery: "worker", roleId: worker.id, when: { kind: "once", at: now + 60000 } });
    const [once] = backend.pendingApprovals();
    expect(backend.reviewAssistantSettings(once.id)).toMatchObject({
      input: { model: PROVIDERS.claude.utilityModel }, role: { id: worker.id, text: worker.text },
    });
    now += 70000;
    expect(() => save(once.id, { when: { kind: "once", at: now - 10000 } })).toThrow();
    expect(backend.listSchedules()).toHaveLength(1);
    await save(once.id, { when: { kind: "once", at: now + 120000 } });
    expect((await fresh).isError).toBeFalsy();
    expect(backend.listSchedules()).toContainEqual(expect.objectContaining({ nextRunAt: now + 120000,
      route: expect.objectContaining({ delivery: "worker", roleId: worker.id }) }));
    expect(backend.pendingApprovals()).toEqual([]);
  });
}

it("delivers a locally edited idle follow-up to the watched thread once", async () => {
  let now = Date.now();
  const t = await fixture(() => now, true);
  const { backend, project, ordinary } = t;
  await backend.updateSettings({ providers: ["claude", "codex"] });
  const owner = await backend.createAssistant({ provider: "codex", permissionMode: "auto", profile: { name: "Owner", instructions: "" } });
  const target = await t.start(project.id);
  feedSdk(backend, target, { type: "result", subtype: "success", is_error: false });
  const draft = { name: "When ready", prompt: "Original", when: { kind: "idle" } };
  const pending = t.session(ordinary).call("propose_assistant_settings", { primaryId: owner.id, change: {
    ...draft, action: "followUp", delivery: "thread", threadId: target, projectId: project.id, workspace: "local", condition: "ready",
  } });
  const [card] = backend.pendingApprovals();
  backend.reviewAssistantSettings(card.id);
  await backend.approveAssistantSettings(card.id, JSON.stringify({ ...draft, prompt: "Edited locally" }));
  expect((await pending).isError).toBeFalsy();
  const [saved] = backend.listSchedules();
  expect(saved).toMatchObject({ threadId: target, route: { primaryId: owner.id, provider: "codex",
    delivery: "thread", targetMode: "auto", condition: "ready" } });
  now = saved.nextRunAt!;
  await backend.runDueSchedules();
  now += 60000;
  await backend.runDueSchedules();
  expect(backend.listSchedules()[0]).toMatchObject({ lastThreadId: target, nextRunAt: null, lastError: null });
  expect(backend.getEvents(target).filter(e => e.event.kind === "user" && e.event.text.includes("Edited locally"))).toHaveLength(1);
});

it.each(["file", "directory", "redirect"])("rejects worktree root replacement by %s during review", async replacement => {
  const t = await fixture();
  const { backend, project } = t;
  const role = backend.createTemplate({ kind: "role", projectId: project.id, name: "Review", text: "Review files",
    workspace: null, permissionMode: null, effort: null, model: null });
  const edit = { name: "Later", prompt: "Review", when: { kind: "cron", cron: "@daily" } };
  const root = join(project.path, "draft-worktrees");
  mkdirSync(root);
  const folder = join(root, slugify(project.name));
  if (replacement !== "redirect") mkdirSync(folder);
  await backend.updateSettings({ worktreesDir: root });
  const pending = t.session(t.ordinary).call("propose_assistant_settings", { primaryId: t.assistant, change: {
    ...edit, action: "followUp", delivery: "worker", projectId: project.id, workspace: "worktree", condition: "ready",
    roleId: role.id, threadId: null,
  } });
  const [card] = backend.pendingApprovals();
  const preview = backend.reviewAssistantSettings(card.id);
  if (preview.action !== "followUp" || !preview.worktreeRoot) throw new Error("Missing worktree root");
  expect(preview.worktreeRoot).toContain("draft-worktrees");
  if (replacement === "redirect") {
    renameSync(root, root + "-original");
    mkdirSync(root + "-other");
    symlinkSync(root + "-other", root);
  } else {
    renameSync(folder, folder + "-old");
    if (replacement === "file") writeFileSync(folder, "fixture");
    else mkdirSync(folder);
  }
  expect(() => backend.reviewAssistantSettings(card.id)).toThrow(/changed/);
  expect(() => backend.approveAssistantSettings(card.id, JSON.stringify(edit))).toThrow(/changed/);
  backend.cancelAssistantSettings(card.id);
  expect((await pending).isError).toBe(true);
  expect(backend.listSchedules()).toEqual([]);
});

it.each(["worker", "thread", "setting-up"])("rejects a scheduled %s when its checkout disappears or is replaced during review", async scenario => {
  const t = await fixture();
  const { backend, project } = t;
  const role = backend.createTemplate({ kind: "role", projectId: project.id, name: "Review", text: "Review files",
    workspace: null, permissionMode: null, effort: null, model: null });
  const edit = { name: "Later", prompt: "Review", when: { kind: "cron", cron: "@daily" } };
  const delivery = scenario === "worker" ? "worker" : "thread";
  const watched = scenario === "setting-up" ? "setup-fixture" : t.ordinary;
  if (scenario === "setting-up") t.store.insertThread({ ...t.store.getThread(t.ordinary)!, id: watched,
    workspace: "worktree", worktreePath: project.path, cwd: project.path, status: "setting-up" });
  const pending = t.session(t.ordinary).call("propose_assistant_settings", { primaryId: t.assistant, change: {
    ...edit, action: "followUp", delivery, projectId: project.id, workspace: "local", condition: "ready",
    ...(delivery === "worker" ? { roleId: role.id, threadId: null } : { threadId: watched }),
  } });
  const [card] = backend.pendingApprovals();
  backend.reviewAssistantSettings(card.id);
  renameSync(project.path, project.path + "-moved");
  try {
    expect(() => backend.reviewAssistantSettings(card.id)).toThrow(/changed/);
    expect(() => backend.approveAssistantSettings(card.id, JSON.stringify(edit))).toThrow(/changed/);
    mkdirSync(project.path);
    expect(() => backend.reviewAssistantSettings(card.id)).toThrow(/changed/);
    expect(() => backend.approveAssistantSettings(card.id, JSON.stringify(edit))).toThrow(/changed/);
  } finally {
    if (existsSync(project.path)) renameSync(project.path, project.path + "-replacement");
    renameSync(project.path + "-moved", project.path);
  }
  backend.cancelAssistantSettings(card.id);
  expect((await pending).isError).toBe(true);
  expect(backend.listSchedules()).toEqual([]);
});

it("rejects a follow-up when its watched thread is about to settle", async () => {
  const t = await fixture();
  const { backend, assistant, ordinary, project } = t;
  const threadId = await t.start(project.id);
  const edit = { name: "Later", prompt: "Review", when: { kind: "idle" } };
  const pending = t.session(ordinary).call("propose_assistant_settings", { primaryId: assistant, change: {
    ...edit, action: "followUp", delivery: "thread", threadId, projectId: project.id, workspace: "local", condition: "ready",
  } });
  const [card] = backend.pendingApprovals();
  backend.reviewAssistantSettings(card.id);
  await backend.settleWhenTurnEnds(threadId);
  expect(t.store.getThread(threadId)?.settledAt).toBeNull();
  expect(() => backend.approveAssistantSettings(card.id, JSON.stringify(edit))).toThrow(/changed/);
  backend.cancelAssistantSettings(card.id);
  expect((await pending).isError).toBe(true);
  expect(backend.listSchedules()).toEqual([]);
});

it("allows a watched worktree during setup but rejects a removed worktree at review and save", async () => {
  const t = await fixture();
  const { store, backend, assistant, ordinary, project } = t;
  const id = "setup-fixture";
  store.insertThread({ ...store.getThread(ordinary)!, id, workspace: "worktree", worktreePath: null, status: "creating" });
  const edit = { name: "Later", prompt: "Review", when: { kind: "idle" } };
  const propose = () => t.session(ordinary).call("propose_assistant_settings", { primaryId: assistant, change: {
    ...edit, action: "followUp", delivery: "thread", threadId: id, projectId: project.id, workspace: "local", condition: "ready",
  } });
  const pending = propose();
  const [card] = backend.pendingApprovals();
  expect(backend.reviewAssistantSettings(card.id)).toMatchObject({ watched: { workspace: "worktree", cwd: "" } });
  store.updateThread(id, { status: "idle" });
  expect(() => backend.reviewAssistantSettings(card.id)).toThrow(/changed/);
  expect(() => backend.approveAssistantSettings(card.id, JSON.stringify(edit))).toThrow(/changed/);
  backend.cancelAssistantSettings(card.id);
  expect((await pending).isError).toBe(true);
  expect((await propose()).isError).toBe(true);
  expect(backend.listSchedules()).toEqual([]);
});

for (const path of ["server", "direct"] as const) {
  it.each(["ordinary", "assistant"] as const)(`${path} rejects follow-ups for %s when the owner or watched provider is disabled`, async role => {
    const t = await fixture();
    const mcp = t.session(t[role]);
    const tool = mcp.server().tools.find(tool => tool.name === "propose_assistant_settings")!;
    const call = (args: Record<string, unknown>) => path === "direct" ? mcp.call("propose_assistant_settings", args) : tool.run(args);
    const { backend, project, assistant } = t;
    await backend.updateSettings({ providers: ["claude", "codex"] });
    const owner = await backend.createAssistant({ provider: "codex", permissionMode: "auto", profile: { name: "Other", instructions: "" } });
    const target = await backend.createThread({ projectId: project.id, prompt: "Hello", workspace: "local", provider: "codex", permissionMode: "auto" });
    const propose = (primaryId: string, threadId: string | null) => call({
      primaryId, change: { action: "followUp", projectId: project.id, threadId, condition: "ready", delivery: "assistant",
        prompt: "Review", name: "Later", when: { kind: "cron", cron: "@daily" }, workspace: "local" },
    });
    const pending = propose(assistant, target.id);
    const [request] = backend.pendingApprovals();
    backend.reviewAssistantSettings(request.id);
    await backend.updateSettings({ providers: ["claude"] });
    expect(() => backend.reviewAssistantSettings(request.id)).toThrow(/changed/);
    backend.cancelAssistantSettings(request.id);
    expect((await pending).isError).toBe(true);
    for (const [primaryId, threadId] of [[owner.id, null], [assistant, target.id]] as const) {
      const denied = propose(primaryId, threadId);
      expect(backend.pendingApprovals()).toEqual([]);
      expect((await denied).isError).toBe(true);
    }
  });

  it.each(["ordinary", "assistant"] as const)(`${path} rejects stale follow-up scope for %s without disclosing a hidden destination`, async role => {
    const t = await fixture();
    const mcp = t.session(t[role]);
    const tool = mcp.server().tools.find(tool => tool.name === "propose_assistant_settings")!;
    const call = (args: Record<string, unknown>) => path === "direct" ? mcp.call("propose_assistant_settings", args) : tool.run(args);
    const { backend, store, project, assistant } = t;
    const worker = backend.createTemplate({ kind: "role", projectId: project.id, name: "Review", text: "Review files",
      workspace: null, permissionMode: null, effort: null, model: null });
    const target = await t.start(project.id);
    const edit = { prompt: "Review", name: "Later", when: { kind: "idle" } };
    const propose = () => call({ primaryId: assistant, change: {
      ...edit, action: "followUp", delivery: "worker", roleId: worker.id, threadId: target, projectId: project.id, workspace: "worktree", condition: "ready",
    } });
    store.updateProject(project.id, { setupScript: "first" });
    for (const invalidate of [
      () => backend.updateSettings({ worktreesDir: join(project.path, "other-root") }),
      () => store.updateProject(project.id, { setupScript: "second" }),
      () => backend.updateTemplate(worker.id, { ...worker, text: "Changed" }),
      () => backend.setAssistantBrowserProfile(t.home, assistant, 0, "off"),
      () => backend.setEffort(assistant, "high"),
      () => backend.setPermissionMode(target, "plan"),
      async () => { await backend.setPermissionMode(t[role], "plan"); await backend.setPermissionMode(t[role], "auto"); },
      () => { const row = store.getThread(target)!; store.deleteThread(target); insertPrivate(store, { ...row, title: "Hidden" }); },
    ]) {
      const pending = propose();
      const [card] = backend.pendingApprovals();
      backend.reviewAssistantSettings(card.id);
      await invalidate();
      expect(() => backend.reviewAssistantSettings(card.id)).toThrow(/changed/);
      expect(() => backend.approveAssistantSettings(card.id, JSON.stringify(edit))).toThrow(/changed/);
      backend.cancelAssistantSettings(card.id);
      expect((await pending).isError).toBe(true);
      expect(backend.listSchedules()).toEqual([]);
    }
    const hidden = await propose();
    expect(hidden.isError).toBe(true);
    expect(JSON.stringify(hidden)).not.toContain("Hidden");
  });
}

it.each(["server", "direct"])("%s keeps coordination available to delegated workers regardless of role guidance", async path => {
  const t = await fixture();
  const { backend, project, store } = t;
  const role = backend.createTemplate({ kind: "role", projectId: project.id, name: "Research", text: "Prefer lookups.",
    workspace: "local", permissionMode: null, effort: null, model: null });
  const worker = await backend.createThread({
    projectId: project.id, prompt: "Compare", workspace: "local", permissionMode: "auto",
    workerRole: { id: role.id, updatedAt: role.updatedAt },
  }, t.ordinary);
  await waitFor(() => t.sessions.has(worker.id), "role worker");
  const session = t.session(worker.id);
  const cached = session.server().tools;
  const invoke = (name: NimisToolName, args: Record<string, unknown>) => {
    const tool = cached.find(tool => tool.name === name)!;
    return path === "direct" ? session.call(name, args) : tool.run(z.object(tool.shape).parse(args));
  };
  // A synthetic marker from an older client cannot turn guidance into an access policy.
  const read = store.getThread.bind(store);
  const spy = vi.spyOn(store, "getThread").mockImplementation(id =>
    id === worker.id ? { ...read(id)!, nimisLookupOnly: true } : read(id));
  try {
    expect(session.server().tools.map(t => t.name)).toEqual(cached.map(t => t.name));
    const preview = await invoke("current_thread", { roleProject: project.id });
    expect(JSON.stringify(preview.content)).toContain(role.id);
    const delegated = await invoke("create_thread", { project: project.id, prompt: "Check", roleId: role.id, watch: [] });
    expect(delegated.isError).toBeFalsy();
    expect(backend.listThreads().some(thread => thread.parentId === worker.id)).toBe(true);
    const proposal = invoke("propose_worker_role", { role: { projectId: null, name: "Docs", text: "Explain" } });
    const [review] = backend.pendingApprovals();
    backend.approveWorkerRole(review.id, review.roleProposal!.draft);
    expect((await proposal).isError).toBeFalsy();
    const settings = invoke("propose_assistant_settings", { primaryId: t.assistant, change: { action: "add", text: "Be brief" } });
    const [card] = backend.pendingApprovals();
    backend.reviewAssistantSettings(card.id);
    backend.approveAssistantSettings(card.id, "Be brief");
    expect((await settings).isError).toBeFalsy();
  } finally {
    spy.mockRestore();
  }
});

for (const path of ["direct", "server"] as const) {
  it.each(["ordinary", "assistant"] as const)(`${path} pins browser profile decisions for %s to one local home and revision`, async role => {
    const t = await fixture();
    const { backend, assistant, home } = t;
    const mcp = t.session(t[role]);
    const tool = mcp.server().tools.find(tool => tool.name === "propose_assistant_settings")!;
    const request = (value: string, id = assistant) => {
      const args = profile(id, "browserProfile", value);
      return path === "direct" ? mcp.call("propose_assistant_settings", args) : tool.run(args);
    };
    const settings = () => backend.getAssistantBrowserProfile(home, assistant);
    expect((await request("shared")).isError).toBe(true);
    expect((await request("alternate", home)).isError).toBe(true);
    const first = request("alternate");
    const [card] = backend.pendingApprovals();
    expect(card.input).toEqual({});
    expect(() => backend.resolveApproval(card.id, true)).toThrow(/Review/);
    expect(() => backend.approveAssistantSettings(card.id, "off")).toThrow(/pending/);
    expect(backend.reviewAssistantSettings(card.id)).toMatchObject({ home, primaryId: assistant, browserProfile: "home" });
    expect(() => backend.approveAssistantSettings(card.id, "shared")).toThrow(/Unsupported/);
    expect(settings().revision).toBe(0);
    await backend.approveAssistantSettings(card.id, "off");
    const result = await first;
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result)).not.toContain("off");
    expect(settings()).toEqual({ revision: 1, profile: "off" });
    expect(() => backend.approveAssistantSettings(card.id, "alternate")).toThrow(/pending/);
    const pending = request("home");
    const [next] = backend.pendingApprovals();
    backend.reviewAssistantSettings(next.id);
    await backend.setAssistantBrowserProfile(home, assistant, 1, "home");
    await backend.setAssistantBrowserProfile(home, assistant, 2, "off");
    expect(() => backend.approveAssistantSettings(next.id, "alternate")).toThrow(/changed/);
    backend.cancelAssistantSettings(next.id);
    expect((await pending).isError).toBe(true);
    expect(settings()).toEqual({ revision: 3, profile: "off" });
    const enable = request("home");
    const [last] = backend.pendingApprovals();
    backend.reviewAssistantSettings(last.id);
    await backend.approveAssistantSettings(last.id, "alternate");
    expect((await enable).isError).toBeFalsy();
    expect(settings()).toEqual({ revision: 4, profile: "alternate" });
  });
}

it("settles a saved browser change even if the previous page cannot close", async () => {
  const t = await fixture();
  const { backend, ordinary, assistant, home } = t;
  const controller = new AbortController();
  let failClose!: (error: Error) => void;
  const close = new Promise<void>((_, reject) => { failClose = reject; });
  vi.spyOn(backend, "closeBrowser").mockReturnValueOnce(close);
  const pending = t.session(ordinary).call("propose_assistant_settings", profile(assistant, "browserProfile", "alternate"), { signal: controller.signal });
  const [card] = backend.pendingApprovals();
  backend.reviewAssistantSettings(card.id);
  const saving = backend.approveAssistantSettings(card.id, "alternate");
  expect(backend.pendingApprovals()).toEqual([]);
  controller.abort();
  failClose(new Error("fixture"));
  await expect(saving).rejects.toThrow(/profile saved.*could not be closed/);
  expect((await pending).isError).toBeFalsy();
  expect(backend.getAssistantBrowserProfile(home, assistant)).toEqual({ profile: "alternate", revision: 1 });
  expect(() => backend.cancelAssistantSettings(card.id)).toThrow(/pending/);
});

for (const path of ["server", "direct"] as const) {
  it.each(["ordinary", "assistant"] as const)(`${path} preserves the checks on a real queued schedule from a %s creator`, async caller => {
    const t = await fixture();
    const mcp = t.session(t[caller]);
    const invoke = (name: NimisToolName, args: Record<string, unknown>) => path === "direct"
      ? mcp.call(name, args) : mcp.server().tools.find(tool => tool.name === name)!.run(args);
    const threadId = await t.start(t.project.id);
    const input = { projectId: t.project.id, name: "Check", prompt: "report", threadId, workspace: "local",
      permissionMode: "auto", model: "claude-haiku-5-5", effort: "low", when: { kind: "cron", cron: "@daily" } };
    expect((await invoke("create_schedule", { requestId: "scheduled", input })).isError).toBeFalsy();
    const [s] = t.backend.listSchedules();
    expect((await invoke("run_schedule_now", { id: s.id, expectedUpdatedAt: s.updatedAt })).isError).toBeFalsy();
    const [item] = t.store.listQueue(threadId);
    expect(item.origin?.scheduled?.check).toBeDefined();
    const revision = t.backend.inspectQueue(threadId, 1, 0).revision;
    const denied = await invoke("edit_queued", { threadId, messageId: item.id, revision, text: "replace" });
    expect(denied.isError).toBe(true);
    expect(denied.content[0]).toMatchObject({ text: expect.stringMatching(/own untouched/) });
    expect(t.store.getQueued(item.id)).toEqual(item);
  });

  it.each(["ordinary", "assistant"] as const)(`${path} schedules requested assistant and role deliveries for %s without another prompt`, async caller => {
    let now = Date.now();
    const t = await fixture(() => now);
    const { backend, project, store } = t;
    const self = t[caller];
    const owner = await backend.createAssistant({ permissionMode: "auto", profile: { name: "Owner", instructions: "" } });
    const role = backend.createTemplate({ kind: "role", projectId: project.id, name: "Summary", text: "Summarize changes.",
      workspace: null, permissionMode: null, effort: null, model: null });
    const mcp = t.session(self);
    const invoke = async (name: NimisToolName, args: Record<string, unknown>, fails = false) => {
      const reply = path === "direct" ? await mcp.call(name, args) : await mcp.server().tools.find(tool => tool.name === name)!.run(args);
      if (reply.content[0].type !== "text") throw new Error("Expected scheduling result");
      expect(!!reply.isError, reply.content[0].text).toBe(fails);
      expect(backend.pendingApprovals()).toEqual([]);
      if (!fails) return JSON.parse(reply.content[0].text);
    };
    const input = { projectId: project.id, name: "Review", prompt: "Review changes", when: { kind: "cron", cron: "@daily" },
      primaryId: owner.id, workspace: "local", threadId: null, condition: "ready", delivery: "assistant" };
    const hidden = legacyPrivateAssistant(store, "Hidden");
    for (const patch of [{ primaryId: hidden.id }, { primaryId: null }, { threadId: hidden.id }, { threadId: t.assistant },
      { roleId: role.id }, { delivery: "worker" }, { delivery: "worker", roleId: "missing" }, { delivery: "thread" },
      { permissionMode: "auto" }, { route: {} }, { grants: [] }, { projectId: owner.projectId }]) {
      await invoke("create_schedule", { input: { ...input, ...patch }, requestId: "one" }, true);
    }
    const { primaryId, delivery, condition, ...base } = input;
    await invoke("create_schedule", { primaryId, delivery, condition, requestId: "one",
      input: { ...base, model: "claude-haiku-5-5", effort: "low", permissionMode: "auto" } }, true);
    expect(backend.listSchedules()).toEqual([]);
    store.updateThread(self, { permissionMode: "plan" });
    await invoke("create_schedule", { requestId: "one", input }, true);
    store.updateThread(self, { permissionMode: "auto" });
    backend.updateTemplate(role.id, { permissionMode: "plan" });
    await invoke("create_schedule", { requestId: "one", input: { ...input, delivery: "worker", roleId: role.id } }, true);
    backend.updateTemplate(role.id, { permissionMode: null });
    expect(backend.listSchedules()).toEqual([]);
    const first = await invoke("create_schedule", { requestId: "one", input });
    const initial = { id: first.id, expectedUpdatedAt: first.updatedAt };
    expect(await invoke("run_schedule_now", initial)).toEqual({ threadId: primaryId });
    await invoke("run_schedule_now", initial, true);
    expect(backend.listSchedules()[0].nextRunAt).toBe(first.nextRunAt);
    feedSdk(backend, primaryId, { type: "result", subtype: "success", is_error: false });
    const revision = { id: first.id, expectedUpdatedAt: backend.listSchedules()[0].updatedAt };
    await invoke("update_schedule", { ...revision, input: { ...input, primaryId: t.assistant } }, true);
    const worker = { ...input, delivery: "worker", roleId: role.id };
    const saved = await invoke("update_schedule", { ...revision, input: worker });
    await invoke("update_schedule", { ...revision, input }, true);
    expect((await invoke("list_schedules", { projectId: project.id })).schedules).toMatchObject([
      { managed: true, primaryId, delivery: "worker", roleId: role.id, condition },
    ]);
    for (const other of [owner.id, await t.start(project.id)]) {
      expect(backend.scheduleTools.listFor(other, project.id)).toEqual([expect.objectContaining({ id: saved.id, managed: false, user: false, delivery: "worker" })]);
      expect(() => backend.scheduleTools.deleteFor(other, saved.id, saved.updatedAt)).toThrow(/manage/);
      // With the user's request it reaches another agent's schedule; a stale revision keeps it intact here.
      expect(() => backend.scheduleTools.deleteFor(other, saved.id, saved.updatedAt - 1, true)).toThrow(/Refresh list_schedules/);
    }
    const paused = await invoke("set_schedule_paused", { id: saved.id, expectedUpdatedAt: saved.updatedAt, paused: true, legacyExtra: true });
    expect(paused.paused).toBe(true);
    await invoke("set_schedule_paused", { id: saved.id, expectedUpdatedAt: paused.updatedAt, paused: false });
    backend.updateTemplate(role.id, { text: "Latest role instructions" });
    now = saved.nextRunAt;
    await backend.runDueSchedules();
    const [ran] = backend.listSchedules();
    expect(ran).toMatchObject({ creatorId: self, lastError: null, lastThreadId: expect.any(String) });
    expect(ran.nextRunAt).toBeGreaterThan(now);
    expect(backend.getThread(ran.lastThreadId!)?.parentId).toBe(owner.id);
    const events = JSON.stringify(backend.getEvents(ran.lastThreadId!));
    expect(events).toContain("Latest role instructions");
    expect(events).toContain(self);
    backend.updateTemplate(role.id, { text: "Second role instructions" });
    store.updateThread(owner.id, { model: "claude-haiku-5-5", effort: "low" });
    const [listed] = (await invoke("list_schedules", { projectId: project.id })).schedules;
    expect(listed).not.toHaveProperty("model");
    expect(listed).not.toHaveProperty("effort");
    now = ran.nextRunAt!;
    await backend.runDueSchedules();
    const [second] = backend.listSchedules();
    expect(second.lastThreadId).not.toBe(ran.lastThreadId);
    expect(backend.getThread(second.lastThreadId!)).toMatchObject({ parentId: owner.id, model: "claude-haiku-5-5", effort: "low" });
    expect(JSON.stringify(backend.getEvents(second.lastThreadId!))).toContain("Second role instructions");
    await invoke("update_schedule", { id: second.id, expectedUpdatedAt: second.updatedAt, input });
    now = second.nextRunAt!;
    await backend.runDueSchedules();
    expect(backend.listSchedules()[0]).toMatchObject({ lastThreadId: primaryId, lastError: null });
    expect(JSON.stringify(backend.getEvents(primaryId))).toContain(self);
    expect(backend.pendingApprovals()).toEqual([]);
  });
}

it("holds direct follow-ups after interruption until the first fresh user request", async () => {
  const t = await fixture();
  const { backend, ordinary, assistant } = t;
  const mcp = t.session(ordinary);
  const input = { projectId: t.project.id, name: "Later", prompt: "Review changes", when: { kind: "cron", cron: "@daily" },
    primaryId: assistant, workspace: "local", threadId: null, condition: "ready", delivery: "assistant" };
  const request = () => mcp.call("create_schedule", { requestId: "later", input });
  await backend.interruptThread(ordinary);
  expect((await request()).isError).toBe(true);
  feedSdk(backend, ordinary, { type: "result", subtype: "error_during_execution", is_error: true });
  expect(t.store.stoppedSinceMessage(ordinary)).toBe(true);
  expect((await request()).isError).toBe(true);
  expect(backend.listSchedules()).toEqual([]);
  backend.sendMessage(ordinary, "Schedule the follow-up");
  expect((await request()).isError).toBeFalsy();
  expect(backend.listSchedules()[0]).toMatchObject({ creatorId: ordinary, route: { primaryId: assistant } });
});

it("queues each recurring delivery to the busy requesting assistant", async () => {
  let now = Date.now();
  const t = await fixture(() => now);
  const { backend, assistant } = t;
  const input = { projectId: t.project.id, name: "Later", prompt: "Self reminder", when: { kind: "cron", cron: "@daily" },
    primaryId: assistant, workspace: "local", threadId: null, condition: "ready", delivery: "assistant" };
  const reply = await t.session(assistant).call("create_schedule", { requestId: "daily", input });
  expect(reply.isError).toBeFalsy();
  for (const count of [1, 2]) {
    now = backend.listSchedules()[0].nextRunAt!;
    await backend.runDueSchedules();
    expect(backend.getQueue(assistant).items).toMatchObject([{ text: expect.stringContaining(input.prompt) }]);
    expect(backend.listSchedules()[0].nextRunAt).toBeGreaterThan(now + 60_000);
    feedSdk(backend, assistant, { type: "result", subtype: "success", is_error: false });
    expect(backend.getQueue(assistant).items).toEqual([]);
    expect(backend.listSchedules()[0]).toMatchObject({ lastThreadId: assistant, lastError: null });
    const events = JSON.stringify(backend.getEvents(assistant));
    expect(events.match(/Self reminder/g)).toHaveLength(count);
    expect(events).not.toContain("Sent by another Nimis thread");
    expect(backend.pendingApprovals()).toEqual([]);
  }
});

it.each(["server", "direct"] as const)("%s rejects removed watched worktrees before committing usage", async path => {
  const t = await fixture();
  const threadId = "watched";
  t.store.insertThread({ ...t.store.getThread(t.ordinary)!, id: threadId, workspace: "worktree", worktreePath: null, status: "idle" });
  const args = { requestId: "watch", input: { name: "Watch", prompt: "Report", when: { kind: "idle" }, threadId,
    primaryId: t.assistant, delivery: "thread", condition: "ready", projectId: t.project.id, workspace: "local" } };
  const mcp = t.session(t.ordinary);
  const create = () => path === "direct" ? mcp.call("create_schedule", args) : mcp.server().tools.find(tool => tool.name === "create_schedule")!.run(args);
  expect((await create()).isError).toBe(true);
  expect(t.backend.listSchedules()).toEqual([]);
  const cwd = t.store.getThread(threadId)!.cwd;
  const missing = cwd + "/missing-destination";
  t.store.updateThread(threadId, { cwd: missing, worktreePath: missing });
  const denied = await create();
  expect(denied.isError).toBe(true);
  expect(JSON.stringify(denied)).not.toContain(missing);
  expect(t.backend.listSchedules()).toEqual([]);
  t.store.updateThread(threadId, { status: "creating", cwd, worktreePath: null });
  expect((await create()).isError).toBeFalsy();
  expect(t.backend.listSchedules()).toMatchObject([{ threadId }]);
});
