import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { commit, makeBackend, makeClone, sh, tempDir, waitFor } from "../test/helpers";
import { CodexEvents } from "./codex/events";
import * as git from "./git";
import type { RunnerHooks } from "./runner";
import { COMPLETE_WORKER_TOOL, nimisMcp } from "./mcp";
import { unchangedWorker } from "./git";
import type { ThreadEvent } from "@shared/types";
import { githubLink, type LinkRecord } from "./links";

async function setup(holdApproval = false, ordinary = false, workspace: "local" | "worktree" = "worktree") {
  const dir = tempDir();
  const { clone } = makeClone(dir);
  const t = await makeBackend(dir);
  onTestFinished(() => t.backend.shutdown());
  const project = await t.backend.addProject(clone);
  const { id } = ordinary ? await t.backend.createThread({ projectId: project.id, prompt: "Hello", workspace: "local" }) : await t.backend.createAssistant({});
  if (!ordinary) t.backend.sendMessage(id, "Hello");
  await waitFor(() => t.results(id).length === 1, "assistant ready");
  const input = { projectId: project.id, prompt: holdApproval ? "slow report" : "Explain this project", workspace };
  const worker = await t.backend.createThread(input, id);
  const threadId = worker.id;
  if (holdApproval) {
    await waitFor(() => t.runners.length === 2, "worker session");
    const { hooks } = t.runners[1] as unknown as { hooks: RunnerHooks };
    void hooks.requestApproval("Bash", {}, "waiting", undefined, new AbortController().signal, "background");
  }
  await waitFor(() => {
    const end = t.backend.getEvents(threadId).find(e => e.event.kind === "turn-end");
    return !!end && !!t.store.turnCommit(threadId, end.seq);
  }, "worker answer");
  const mcp = nimisMcp(t.backend, id);
  const inspect = async (compact = false) => {
    const result = await mcp.call("get_thread", { threadId, compact });
    return JSON.parse(result.content[0].text).completionToken;
  };
  const confirm = (completionToken: string) => mcp.call("complete_worker", { threadId, completionToken, fullyResolved: true });
  const current = () => t.thread(threadId)!;
  return { ...t, id, threadId, inspect, confirm, current, clone };
}

it.each([true, false])("requires full inspection and explicit resolution, waits for a successful report and allows restore (ordinary %s)", async ordinary => {
  const t = await setup(false, ordinary);
  expect(t.current().settledAt).toBeNull();
  expect(await t.inspect()).toBeUndefined();
  t.backend.sendMessage(t.id, "slow report");
  expect(await t.inspect(true)).toBeUndefined();
  const token = await t.inspect();
  expect(token).toBeTruthy();
  expect((await t.confirm("wrong")).isError).toBe(true);
  const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
  const input = { threadId: t.threadId, completionToken: token, fullyResolved: true };
  expect(await hooks.requestApproval(COMPLETE_WORKER_TOOL, input, "tool", undefined, new AbortController().signal)).toMatchObject({ allow: true });
  expect(t.backend.pendingApprovals()).toEqual([]);
  expect((await t.confirm(token)).isError).toBeUndefined();
  expect(t.current().settledAt).toBeNull();
  await waitFor(() => !!t.current().settledAt, "automatic settlement");
  expect(t.results(t.id)).toHaveLength(2);
  t.backend.unsettleThread(t.threadId);
  expect(t.current().settledAt).toBeNull();
  expect(sh(t.current().cwd, "branch", "--show-current")).toBe(t.current().branch);
});

it.each([
  ["direct", true], ["direct", false], ["server", true], ["server", false],
] as const)("allows requested completion in a later turn via %s (ordinary %s)", async (path, ordinary) => {
  const t = await setup(false, ordinary);
  t.backend.sendMessage(t.id, "slow report");
  const token = await t.inspect();
  await waitFor(() => t.results(t.id).length === 2, "reviewed");
  t.backend.sendMessage(t.id, "slow report");
  expect((await t.confirm(token)).isError).toBe(true);
  const mcp = nimisMcp(t.backend, t.id);
  const tool = mcp.server().tools.find(d => d.name === "complete_worker")!;
  const complete = (userRequested: unknown) => {
    const args = { threadId: t.threadId, completionToken: token, fullyResolved: true, userRequested };
    return path === "direct" ? mcp.call("complete_worker", args) : tool.run(args);
  };
  expect((await complete("false")).isError).toBe(true);
  const completed = await complete(true);
  expect(completed.isError).toBeFalsy();
  expect(completed.content[0]).toMatchObject({ text: expect.stringMatching(/Accepted on the user's request although your review is from an earlier turn\./) });
  await waitFor(() => !!t.current().settledAt, "settled");
});

it.each(["follow-up", "failed report", "dirty", "queue", "no confirmation"])("leaves the worker active after %s", async change => {
  const t = await setup();
  const probe = vi.spyOn(git, "unchangedWorker");
  onTestFinished(() => probe.mockRestore());
  t.backend.sendMessage(t.id, change === "failed report" ? "slow fail" : "slow report");
  const token = await t.inspect();
  expect(token).toBeTruthy();
  if (change !== "no confirmation") expect((await t.confirm(token)).isError).toBeUndefined();
  if (change === "follow-up") t.backend.sendMessage(t.threadId, "More work");
  if (change === "queue") t.backend.sendMessage(t.id, "Keep this open");
  if (change === "dirty") writeFileSync(join(t.current().cwd, "keep"), "mine");
  await waitFor(() => t.results(t.id).length >= 2 && !t.backend.getQueue(t.id).items.length && t.statusOf(t.id) !== "running", "report");
  if (change === "dirty") {
    expect(probe).toHaveBeenCalledOnce();
    expect(await probe.mock.results[0].value).toBe(false);
  } else expect(probe).not.toHaveBeenCalled();
  expect(t.current().settledAt).toBeNull();
  expect((await t.confirm(token)).isError).toBe(true);
});

it("rejects published, changed, detached and dirty branches", async () => {
  const t = await setup();
  const { cwd, branch } = t.current();
  const head = () => sh(cwd, "rev-parse", "HEAD");
  const safe = () => unchangedWorker(t.clone, cwd, branch!, head());
  expect(await safe()).toBe(true);
  writeFileSync(join(cwd, "keep"), "mine");
  expect(await safe()).toBe(false);
  commit(cwd, "keep", "mine");
  expect(await safe()).toBe(false);
  sh(cwd, "switch", "--detach", "origin/main");
  expect(await safe()).toBe(false);
  sh(cwd, "switch", "-c", "published");
  sh(cwd, "push", "origin", "published");
  expect(await unchangedWorker(t.clone, cwd, "published", head())).toBe(false);
});

it("rechecks the worker after Git returns, even if a follow-up has already finished", async () => {
  const t = await setup();
  let allow!: (ok: boolean) => void;
  const check = new Promise<boolean>(resolve => { allow = resolve; });
  const probe = vi.spyOn(git, "unchangedWorker").mockReturnValueOnce(check);
  onTestFinished(() => probe.mockRestore());
  t.backend.sendMessage(t.id, "slow report");
  expect((await t.confirm(await t.inspect())).isError).toBeUndefined();
  await waitFor(() => probe.mock.calls.length > 0, "Git probe");
  t.backend.sendMessage(t.threadId, "Another task");
  await waitFor(() => t.results(t.threadId).length === 2, "follow-up");
  allow(true);
  await new Promise(resolve => setImmediate(resolve));
  expect(t.current().settledAt).toBeNull();
});

it.each([
  ["worker", "review"], ["lead", "review"], ["worker", "report"], ["lead", "report"], ["worker", "Git check"], ["lead", "Git check"],
] as const)("doesn't complete the worker while the %s's permissions are changing at the %s", async (who, when) => {
  const t = await setup();
  let allow!: (ok: boolean) => void;
  const probe = vi.spyOn(git, "unchangedWorker").mockReturnValueOnce(new Promise<boolean>(resolve => { allow = resolve; }));
  onTestFinished(() => probe.mockRestore());
  // The change would widen what's allowed, so the stored mode stays within the lead's until it's confirmed.
  const [id, runner] = who === "lead" ? [t.id, t.runners[0]] : [t.threadId, t.runners[1]];
  for (const thread of [t.id, t.threadId]) t.store.updateThread(thread, { permissionMode: "auto" });
  let refuse!: () => void;
  vi.spyOn(runner, "setPermissionMode").mockReturnValueOnce(new Promise((_, reject) => { refuse = () => reject(new Error("refused")); }));
  const change = () => {
    const changing = t.backend.setPermissionMode(id, "bypassPermissions").catch((err: Error) => err.message);
    return async () => {
      refuse();
      expect(await changing).toBe("refused");
      expect(t.thread(id)!.permissionMode).toBe("auto");
    };
  };

  t.backend.sendMessage(t.id, "slow report");
  const token = await t.inspect();
  if (when === "review") {
    const end = change();
    expect((await t.confirm(token)).isError).toBe(true);
    await end();
    // Nothing else stood in the way.
    expect((await t.confirm(token)).isError).toBeUndefined();
    return;
  }
  expect((await t.confirm(token)).isError).toBeUndefined();
  if (when === "report") {
    const end = change();
    await waitFor(() => t.results(t.id).length === 2, "report");
    await new Promise(resolve => setImmediate(resolve));
    expect(probe).not.toHaveBeenCalled();
    await end();
  } else {
    await waitFor(() => probe.mock.calls.length > 0, "Git check");
    const end = change();
    allow(true);
    await new Promise(resolve => setImmediate(resolve));
    await end();
  }
  expect(t.current().settledAt).toBeNull();
});

it.each([true, false])("requires the active parent and rechecks the worker ceiling (ordinary %s)", async ordinary => {
  const t = await setup(false, ordinary);
  const other = ordinary ? await t.backend.createAssistant({ permissionMode: "auto" })
    : await t.backend.createThread({ projectId: t.current().projectId, prompt: "hello", workspace: "local", permissionMode: "auto" });
  if (!ordinary) await waitFor(() => t.statusOf(other.id) === "idle", "other ready");
  for (const id of [t.id, t.threadId]) t.store.updateThread(id, { permissionMode: "auto" });
  t.backend.sendMessage(t.id, "slow report");
  const token = await t.inspect();
  expect(token).toBeTruthy();
  t.backend.sendMessage(other.id, "hello");
  expect(t.statusOf(other.id)).toBe("running");
  expect(t.store.watchersOf(t.threadId)).toEqual([]);
  // The parent's current review outranks another thread's.
  expect(t.backend.reviewWorker(other.id, t.threadId)).toBeUndefined();
  expect(() => t.backend.confirmWorker(other.id, t.threadId, token)).toThrow(/No current review/);
  expect(() => t.backend.confirmWorker(other.id, t.threadId, token, true)).toThrow(/No current review/);
  await waitFor(() => t.statusOf(other.id) === "idle", "unrelated report");
  expect((await t.confirm(token)).isError).toBeFalsy();
  t.store.updateThread(t.threadId, { permissionMode: "bypassPermissions" });
  expect(await t.inspect()).toBeUndefined();
  expect((await t.confirm(token)).isError).toBe(true);
  await waitFor(() => t.statusOf(t.id) === "idle", "parent report");
  expect(t.current().settledAt).toBeNull();
});

it.each([true, false])("completes another thread's worker only on the user's request (ordinary %s)", async ordinary => {
  const t = await setup(false, ordinary);
  const other = ordinary ? await t.backend.createAssistant({ permissionMode: "auto" })
    : await t.backend.createThread({ projectId: t.current().projectId, prompt: "hello", workspace: "local", permissionMode: "auto" });
  if (!ordinary) await waitFor(() => t.statusOf(other.id) === "idle", "other ready");
  else { t.backend.sendMessage(other.id, "hello"); await waitFor(() => t.statusOf(other.id) === "idle", "other ready"); }
  for (const id of [t.id, t.threadId]) t.store.updateThread(id, { permissionMode: "auto" });
  const mcp = nimisMcp(t.backend, other.id);
  t.backend.sendMessage(other.id, "slow report");
  const token = JSON.parse((await mcp.call("get_thread", { threadId: t.threadId })).content[0].text).completionToken;
  expect(token).toBeTruthy();
  const complete = (userRequested?: boolean) => mcp.call("complete_worker", { threadId: t.threadId, completionToken: token, fullyResolved: true, userRequested });
  expect((await complete()).content[0].text).toMatch(/Another thread delegated this worker.*userRequested/);
  const completed = await complete(true);
  expect(completed.isError).toBeFalsy();
  expect(completed.content[0].text).toMatch(/Accepted on the user's request although another thread delegated it\./);
  // Its parent can't replace a completion the user asked another thread for.
  t.backend.sendMessage(t.id, "slow report");
  expect(await t.inspect()).toBeUndefined();
  await waitFor(() => !!t.current().settledAt, "settled after the other thread's report");
});

it("excludes unrelated workers, opt-outs and open PRs", async () => {
  const t = await setup();
  const other = await t.backend.createThread({ projectId: t.current().projectId, prompt: "Another project", workspace: "worktree" });
  await waitFor(() => !!t.results(other.id).length, "unrelated worker");
  t.backend.sendMessage(t.id, "slow report");
  expect(t.backend.reviewWorker(t.id, other.id)).toBeUndefined();
  expect(t.backend.reviewWorker(other.id, t.threadId)).toBeUndefined();
  expect(nimisMcp(t.backend, other.id).server().tools.some(tool => tool.name === "complete_worker")).toBe(true);
  t.backend.setAutoSettle(t.threadId, false);
  expect(await t.inspect()).toBeUndefined();
  t.backend.setAutoSettle(t.threadId, true);
  expect(await t.inspect()).toBeTruthy();
  await t.backend.addLink(t.threadId, "https://github.com/octo/demo/pull/42");
  expect(await t.inspect()).toBeUndefined();
});

it("keeps implementation and ongoing reviews active while allowing a one-off review", async () => {
  const t = await setup();
  t.backend.sendMessage(t.id, "slow report");
  const link = (ref: string, over: Partial<LinkRecord>): LinkRecord => ({
    id: ref, threadId: t.threadId, kind: "github-pr", ref, url: null, role: "implementing", source: "agent",
    title: null, state: "open", pr: null, createdAt: 1, updatedAt: 1, dismissed: false, ...over,
  });
  t.store.saveLink(link("octo/demo#42", {}));
  expect(await t.inspect()).toBeUndefined();
  t.store.saveLink(link("octo/demo#42", { state: "merged" }));
  expect(await t.inspect()).toBeTruthy();
  // A ticket's state says nothing nimis can read as done, so it holds the worker.
  t.store.saveLink(link("CLD-1", { kind: "jira", state: "Done" }));
  expect(await t.inspect()).toBeUndefined();
  t.store.saveLink(link("CLD-1", { kind: "jira", state: "Done", dismissed: true }));
  expect(await t.inspect()).toBeTruthy();
  t.store.saveLink(link("octo/demo#7", { role: "reviewing" }));
  expect(await t.inspect()).toBeTruthy();
  await expect(t.backend.settleThread(t.threadId, t.id)).rejects.toThrow(/Pending work/);
  t.store.saveLink(link("octo/demo#7", { role: "reviewing", state: "closed" }));
  expect(await t.inspect()).toBeTruthy();
  // Re-reviewing that PR on each push, which settling would stop.
  t.store.saveLink(link("octo/demo#7", { role: "reviewing", reviewHead: "" }));
  expect(await t.inspect()).toBeUndefined();
});

it.each([true, false])("completes a reviewed local investigation only after the lead reports (ordinary %s)", async ordinary => {
  const t = await setup(false, ordinary, "local");
  expect(t.current().worktreePath).toBeNull();
  t.backend.sendMessage(t.id, "slow report");
  expect(await t.inspect(true)).toBeUndefined();
  const token = await t.inspect();
  expect(token).toBeTruthy();
  expect((await t.confirm(token)).isError).toBeFalsy();
  expect(t.current().settledAt).toBeNull();
  await waitFor(() => !!t.current().settledAt, "reviewed local assignment");
  t.backend.unsettleThread(t.threadId);
  expect(t.current().cwd).toBe(t.clone);
  expect(await t.inspect()).toBeUndefined();
});

it("rechecks a hold saved after confirmation", async () => {
  const t = await setup(false, false, "local");
  t.backend.sendMessage(t.id, "slow report");
  expect((await t.confirm(await t.inspect())).isError).toBeFalsy();
  t.backend.changeAssistantMemory(t.backend.getAssistantMemory().version, {
    action: "save", id: null, note: { category: "Holds", text: "Keep this investigation active", why: "", when: "",
      projectId: t.current().projectId, threadId: t.threadId },
  });
  expect(await t.inspect()).toBeUndefined();
  await waitFor(() => t.statusOf(t.id) === "idle", "lead report");
  expect(t.current().settledAt).toBeNull();
});

it.each(["one-off", "re-review", "opt-out", "follow-up", "PR watch"])("rechecks a finished PR review after the lead reports (%s)", async change => {
  const t = await setup();
  const link: LinkRecord = { ...githubLink("o/r", "github-pr", 7), id: "review", threadId: t.threadId,
    role: "reviewing", source: "agent", title: null, state: "open", pr: null, createdAt: 1, updatedAt: 1, dismissed: false };
  t.store.saveLink(link);
  t.backend.sendMessage(t.id, "slow report");
  expect((await t.confirm(await t.inspect())).isError).toBeFalsy();
  if (change === "PR watch") t.backend.watchThread(t.id, t.threadId, ["pr-review"]);
  if (change === "re-review") t.store.saveLink({ ...link, reviewHead: "" });
  if (change === "opt-out") t.backend.setAutoSettle(t.threadId, false);
  if (change === "follow-up") t.backend.sendMessage(t.threadId, "Read again");
  await waitFor(() => t.statusOf(t.id) === "idle", "lead report");
  if (change === "one-off") await waitFor(() => !!t.current().settledAt, "finished review");
  else expect(t.current().settledAt).toBeNull();
  expect(t.current().links[0]).toMatchObject({ state: "open", role: "reviewing" });
});

it("ends an assignment when the worker takes on work as it runs, not when it links a PR it reviews", async () => {
  const t = await setup();
  const backend = t.backend as unknown as { workerReviews: { assignments: Map<string, object> }; appendEvent(id: string, event: ThreadEvent): void };
  const linked = (role: LinkRecord["role"], n: number): ThreadEvent => ({
    kind: "linked",
    link: { id: `l${n}`, threadId: t.threadId, kind: "github-pr", ref: `o/r#${n}`, url: null, role, source: "auto", title: null, state: "open", pr: null, createdAt: 1, updatedAt: 1 },
  });
  backend.workerReviews.assignments.set(t.threadId, {});
  backend.appendEvent(t.threadId, linked("reviewing", 1));
  expect(backend.workerReviews.assignments.has(t.threadId)).toBe(true);
  backend.appendEvent(t.threadId, linked("implementing", 2));
  expect(backend.workerReviews.assignments.has(t.threadId)).toBe(false);
});

it("keeps ignored files and tracked changes hidden by index flags out of automatic cleanup", async () => {
  const t = await setup();
  const { cwd, branch } = t.current();
  const safe = () => unchangedWorker(t.clone, cwd, branch!, sh(cwd, "rev-parse", "HEAD"));
  const file = sh(cwd, "ls-files").split("\n")[0];
  sh(cwd, "update-index", "--assume-unchanged", file);
  writeFileSync(join(cwd, file), "unpublished");
  expect(await safe()).toBe(false);
  sh(cwd, "update-index", "--no-assume-unchanged", file);
  sh(cwd, "restore", file);
  commit(cwd, ".gitignore", ".env\n");
  sh(cwd, "push", "origin", "HEAD:main");
  expect(await safe()).toBe(true);
  writeFileSync(join(cwd, ".env"), "unpublished");
  expect(await safe()).toBe(false);
});

it("drops eligibility if a late approval opens and resolves during the Git check", async () => {
  const t = await setup();
  const { hooks } = t.runners[1] as unknown as { hooks: RunnerHooks };
  const probe = vi.spyOn(git, "unchangedWorker").mockImplementationOnce(async () => {
    const decision = hooks.requestApproval("Bash", {}, "late", undefined, new AbortController().signal);
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
    await decision;
    return true;
  });
  onTestFinished(() => probe.mockRestore());
  t.backend.sendMessage(t.id, "slow report");
  expect((await t.confirm(await t.inspect())).isError).toBeUndefined();
  await waitFor(() => probe.mock.calls.length > 0, "late approval");
  expect(t.current().settledAt).toBeNull();
});

it("does not count progress followed by another tool as a final report", async () => {
  const t = await setup();
  const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
  const probe = vi.spyOn(git, "unchangedWorker").mockResolvedValue(false);
  onTestFinished(() => probe.mockRestore());
  t.backend.sendMessage(t.id, "slow report");
  expect((await t.confirm(await t.inspect())).isError).toBeUndefined();
  hooks.onEvent({ type: "record", event: { kind: "reply", blocks: [{ type: "text", text: "Checking" }] } });
  hooks.onEvent({ type: "record", event: { kind: "reply", blocks: [{ type: "tool", id: "check", name: "Read", input: {} }] } });
  const uuid = t.backend.getEvents(t.id).flatMap(({ event }) => event.kind === "user" ? [event.uuid!] : []).at(-1)!;
  hooks.onEvent({ type: "record", event: { ...t.results(t.id)[0], answers: [uuid] } });
  expect(probe).not.toHaveBeenCalled();
});

it("rejects active background work", async () => {
  const t = await setup();
  t.backend.sendMessage(t.id, "slow report");
  const token = await t.inspect();
  expect(token).toBeTruthy();
  const { hooks } = t.runners[1] as unknown as { hooks: RunnerHooks };
  hooks.onEvent({ type: "record", event: { kind: "task", change: "started", taskId: "build", background: true } });
  expect((await t.confirm(token)).isError).toBe(true);
});

it("requires the worker to have finished without an approval still pending", async () => {
  const t = await setup(true);
  expect(t.current().status).toBe("awaiting-approval");
  t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
  expect(t.current().status).toBe("idle");
  t.backend.sendMessage(t.id, "slow report");
  expect(await t.inspect()).toBeUndefined();
});

it("never adopts a refreshed branch, even at the same commit", async () => {
  const t = await setup();
  const { cwd, branch } = t.current();
  sh(cwd, "switch", "-c", "unrelated");
  await t.backend.refreshLinks(t.threadId);
  expect(t.current().branch).toBe("unrelated");
  t.backend.sendMessage(t.id, "slow report");
  expect(await t.inspect()).toBeUndefined();
  sh(cwd, "switch", branch!);
  await t.backend.refreshLinks(t.threadId);
  expect(t.current().branch).toBe(branch);
  expect(await t.inspect()).toBeUndefined();
});

it("invalidates an earlier review when a refresh can no longer identify the checkout", async () => {
  const t = await setup();
  t.backend.sendMessage(t.id, "slow report");
  const token = await t.inspect();
  expect(token).toBeTruthy();
  sh(t.current().cwd, "switch", "--detach");
  await t.backend.refreshLinks(t.threadId);
  expect((await t.confirm(token)).isError).toBe(true);
  expect(await t.inspect()).toBeUndefined();
});

it("drops an already confirmed worker if a different branch is discovered before settlement", async () => {
  const t = await setup();
  const probe = vi.spyOn(git, "unchangedWorker").mockImplementationOnce(async () => {
    sh(t.current().cwd, "switch", "-c", "unrelated");
    await t.backend.refreshLinks(t.threadId);
    return true;
  });
  onTestFinished(() => probe.mockRestore());
  t.backend.sendMessage(t.id, "slow report");
  expect((await t.confirm(await t.inspect())).isError).toBeUndefined();
  await waitFor(() => t.current().branch === "unrelated", "branch refresh");
  await probe.mock.results[0].value;
  expect(t.current().settledAt).toBeNull();
});

async function codexSetup() {
  const dir = tempDir();
  const { clone } = makeClone(dir);
  const turns = new Map<string, { hooks: RunnerHooks; uuid: string }>();
  const t = await makeBackend(dir, { runner: (thread, hooks) => ({
    send: (_, uuid) => { turns.set(thread.id, { hooks, uuid }); },
    stop: async () => {}, interrupt: async () => {}, setModel: async () => {}, setPermissionMode: async mode => mode, readFile: async () => null,
    setEffort: async () => {}, stopTask: async () => {}, backgroundTask: async () => false,
  }) });
  onTestFinished(() => t.backend.shutdown());
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const project = await t.backend.addProject(clone);
  const { id } = await t.backend.createAssistant({ provider: "codex" });
  t.backend.sendMessage(id, "Review the result");
  const worker = await t.backend.createThread({ projectId: project.id, prompt: "Investigate", provider: "codex", workspace: "worktree" }, id);
  await waitFor(() => turns.has(worker.id), "Codex assignment");
  function finish(threadId: string, phase: string | undefined) {
    const { hooks, uuid } = turns.get(threadId)!;
    const events = new CodexEvents(threadId);
    const emit = (method: string, params: object) => {
      for (const e of events.notification(method, { threadId, ...params })) hooks.onEvent(e);
    };
    emit("turn/started", { turn: { id: uuid } });
    emit("item/started", { item: { type: "userMessage", clientId: uuid } });
    emit("item/completed", { item: { type: "agentMessage", phase, text: phase === "final_answer" ? "Finished. ".repeat(threadId === worker.id ? 500 : 1) : "I am still checking." } });
    emit("turn/completed", { turn: { id: uuid, status: "completed" } });
    expect(t.results(threadId).at(-1)?.ok).toBe(true);
  }
  const inspect = async () => JSON.parse((await nimisMcp(t.backend, id).call("get_thread", { threadId: worker.id })).content[0].text).completionToken;
  return { ...t, id, worker, finish, inspect };
}

it.each(["commentary", undefined, "unknown"])("rejects a Codex worker reply with phase %s", async phase => {
  const t = await codexSetup();
  t.finish(t.worker.id, phase);
  expect(await t.inspect()).toBeUndefined();
});

it.each(["commentary", undefined, "unknown", "final_answer"])("checks Codex assistant report phase %s", async phase => {
  const t = await codexSetup();
  const probe = vi.spyOn(git, "unchangedWorker");
  onTestFinished(() => probe.mockRestore());
  t.finish(t.worker.id, "final_answer");
  const end = t.backend.getEvents(t.worker.id).at(-1)!;
  await waitFor(() => !!t.store.turnCommit(t.worker.id, end.seq), "worker commit");
  const token = await t.inspect();
  expect(token).toBeTruthy();
  t.backend.confirmWorker(t.id, t.worker.id, token);
  t.finish(t.id, phase);
  if (phase === "final_answer") await waitFor(() => !!t.thread(t.worker.id)?.settledAt, "Codex settlement");
  else {
    expect(probe).not.toHaveBeenCalled();
    expect(t.thread(t.worker.id)?.settledAt).toBeNull();
  }
});

it("asks for the review rounds of the PRs a worker implemented, until they're recorded", async () => {
  const t = await setup();
  const link = (n: number, role: LinkRecord["role"]) => ["open", "merged"].forEach((state, i) => t.store.saveLink({
    ...githubLink("o/r", "github-pr", n), id: `link-${n}`, threadId: t.threadId, role, source: "agent", title: null, state, pr: null, createdAt: n, updatedAt: n + i, dismissed: false,
  }));
  link(1, "implementing");
  link(2, "reviewing");
  t.backend.sendMessage(t.id, "slow report");
  const reply = async () => (await t.confirm(await t.inspect())).content[0].text;
  const asked = await reply();
  expect(asked).toContain("how many review rounds o/r#1 took, record it with record_pr_outcome");
  expect(asked).not.toContain("o/r#2");
  t.store.prs.record({ pr: "o/r#1", reviewRounds: 0 }, () => githubLink("o/r", "github-pr", 1));
  expect(await reply()).not.toContain("record_pr_outcome");
});
