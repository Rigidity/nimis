import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { commit, makeBackend, makeClone, sh, tempDir, waitFor } from "../test/helpers";
import * as git from "./git";
import type { RunnerHooks } from "./runner";
import { COMPLETE_WORKER_TOOL, nimisMcp } from "./mcp";
import { unchangedWorker } from "./git";

async function setup(holdApproval = false) {
  const dir = tempDir();
  const { clone } = makeClone(dir);
  const t = await makeBackend(dir);
  onTestFinished(() => t.backend.shutdown());
  const project = await t.backend.addProject(clone);
  const { id } = await t.backend.createAssistant({});
  t.backend.sendMessage(id, "Hello");
  await waitFor(() => t.results(id).length === 1, "assistant ready");
  const input = { projectId: project.id, prompt: holdApproval ? "slow report" : "Explain this project", workspace: "worktree" as const };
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

it("requires full inspection and explicit resolution, waits for a successful report and allows restore", async () => {
  const t = await setup();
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

it("excludes unrelated workers, opt-outs and open PRs", async () => {
  const t = await setup();
  const other = await t.backend.createThread({ projectId: t.current().projectId, prompt: "Another project", workspace: "worktree" });
  await waitFor(() => !!t.results(other.id).length, "unrelated worker");
  t.backend.sendMessage(t.id, "slow report");
  expect(t.backend.reviewWorker(t.id, other.id)).toBeUndefined();
  expect(t.backend.reviewWorker(other.id, t.threadId)).toBeUndefined();
  expect(nimisMcp(t.backend, other.id).server().tools.some(tool => tool.name === "complete_worker")).toBe(false);
  t.backend.setAutoSettle(t.threadId, false);
  expect(await t.inspect()).toBeUndefined();
  t.backend.setAutoSettle(t.threadId, true);
  expect(await t.inspect()).toBeTruthy();
  await t.backend.addLink(t.threadId, "https://github.com/octo/demo/pull/42");
  expect(await t.inspect()).toBeUndefined();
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

it("rejects a goal still awaiting review and active background work", async () => {
  const t = await setup();
  t.backend.sendMessage(t.id, "slow report");
  t.backend.goals.current = {
    id: "goal", owner: t.id, provider: "claude", model: null, projectId: t.current().projectId,
    repo: "acme/demo", scope: "test", issues: [1], exclude: [], slots: 1, limit: 1, minutes: 10, native: false,
    state: "paused", reason: "", jobs: [{ issue: 1, threadId: t.threadId, state: "review" }],
  };
  expect(await t.inspect()).toBeUndefined();
  t.backend.goals.current = null;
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
