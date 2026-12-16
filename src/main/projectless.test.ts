import { existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { NO_PROJECT, type ScheduleInput } from "@shared/types";
import { makeBackend, tempDir, waitFor } from "../test/helpers";

it("runs general tasks with no projects, queues at approval and resumes in the same folder", async () => {
  const dir = tempDir();
  const t = await makeBackend(dir);
  const first = await t.backend.createThread({
    projectId: NO_PROJECT, workspace: "worktree", prompt: "tool https://github.com/example/demo/pull/5", permissionMode: "default",
  });
  expect(first).toMatchObject({ assistant: false, branch: null, workspace: "local", worktreePath: null });
  expect(existsSync(join(first.cwd, ".git"))).toBe(false);
  await waitFor(() => t.backend.pendingApprovals().length === 1, "approval");
  t.backend.sendMessage(first.id, "follow up");
  expect(t.queued(first.id)).toEqual(["follow up"]);
  t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
  await waitFor(() => t.results(first.id).length === 2, "queue drained");
  expect(t.thread(first.id)?.links).toEqual([]);
  expect(t.backend.listProjects()).toEqual([]);
  await expect(t.backend.removeProject(NO_PROJECT)).rejects.toThrow();
  const sessionId = t.thread(first.id)?.sessionId;
  expect(sessionId).toBeTruthy();
  await t.backend.settleThread(first.id);
  t.backend.shutdown();

  const next = await makeBackend(dir);
  expect(next.backend.listThreads(NO_PROJECT)).toHaveLength(1);
  next.backend.unsettleThread(first.id);
  next.backend.sendMessage(first.id, "again");
  await waitFor(() => next.results(first.id).length === 3, "resumed turn");
  expect(next.runnerThreads[0]).toMatchObject({ cwd: first.cwd, sessionId });
  const file = join(first.cwd, "keep.txt");
  writeFileSync(file, "saved");
  await next.backend.deleteThread(first.id, true);
  expect(readFileSync(file, "utf8")).toBe("saved");
  const empty = await next.backend.createThread({ projectId: NO_PROJECT, workspace: "local", prompt: "hello" });
  await waitFor(() => next.statusOf(empty.id) === "idle", "empty thread");
  await next.backend.deleteThread(empty.id, false);
  expect(existsSync(empty.cwd)).toBe(false);
  expect(next.backend.listThreads()).toEqual([]);
  next.backend.shutdown();
});

it("fires recurring and one-off schedules without registering a repository", async () => {
  let clock = Date.now();
  const dir = tempDir();
  const options = { backend: { now: () => clock, scheduleTimer: false } };
  const first = await makeBackend(dir, options);
  const input: ScheduleInput = {
    projectId: NO_PROJECT, prompt: "report", name: "daily", threadId: null,
    when: { kind: "cron", cron: "@daily" }, workspace: "worktree", model: "claude-haiku-5-5",
    effort: "low", permissionMode: "default",
  };
  const daily = first.backend.createSchedule(input);
  expect(daily.workspace).toBe("local");
  first.backend.shutdown();
  const t = await makeBackend(dir, options);
  clock = daily.nextRunAt!;
  await t.backend.runDueSchedules();
  const [thread] = t.backend.listThreads();
  await waitFor(() => t.statusOf(thread.id) === "idle", "first run");
  expect(t.backend.listSchedules()[0].nextRunAt).toBeGreaterThan(clock);
  t.backend.createSchedule({ ...input, threadId: thread.id, when: { kind: "once", at: clock + 1000 } });
  clock += 1000;
  await t.backend.runDueSchedules();
  await waitFor(() => t.results(thread.id).length === 2, "scheduled follow-up");
  clock = t.backend.listSchedules().find(s => s.id === daily.id)!.nextRunAt!;
  await t.backend.runDueSchedules();
  expect(new Set(t.backend.listThreads().map(t => t.cwd)).size).toBe(2);
  const once = t.backend.listSchedules().find(s => s.threadId === thread.id)!;
  mkdirSync(join(thread.cwd, ".git"));
  await expect(t.backend.runScheduleNow(once.id)).rejects.toThrow(/outside Git/);
  expect(t.backend.listSchedules().find(s => s.id === once.id)?.lastError).toMatch(/outside Git/);
  expect(t.results(thread.id)).toHaveLength(2);
  expect(t.backend.listProjects()).toEqual([]);
  t.backend.shutdown();
});

it("refuses a data directory inside a checkout", async () => {
  const dir = tempDir();
  mkdirSync(join(dir, ".git"));
  const t = await makeBackend(dir);
  await expect(t.backend.createThread({ projectId: NO_PROJECT, workspace: "local", prompt: "hello" })).rejects.toThrow(/outside Git/);
  expect(t.runnersCreated()).toBe(0);
  expect(existsSync(join(dir, "general"))).toBe(false);
  t.backend.shutdown();
});

it("delivers the destination in a general task's completion report", async () => {
  const t = await makeBackend(tempDir(), { backend: { watchBatchMs: 10 } });
  const input = { projectId: NO_PROJECT, prompt: "hello", workspace: "local" } as const;
  const owner = await t.backend.createThread(input);
  await waitFor(() => t.statusOf(owner.id) === "idle", "coordinator");
  const child = await t.backend.createThread(input, owner.id, ["finished"]);
  await waitFor(() => t.results(owner.id).length === 2, "watch report");
  expect(t.backend.getEvents(owner.id).some(({ event }) =>
    event.kind === "user" && event.text.includes(child.id) && event.text.includes("No project")
  )).toBe(true);
  t.backend.shutdown();
});

it("leaves interrupted work and its queue stopped if the task folder became a checkout", async () => {
  const dir = tempDir();
  const first = await makeBackend(dir);
  const thread = await first.backend.createThread({ projectId: NO_PROJECT, workspace: "local", prompt: "tool", permissionMode: "default" });
  await waitFor(() => first.backend.pendingApprovals().length === 1, "approval");
  expect(first.thread(thread.id)?.sessionId).toBeTruthy();
  first.backend.sendMessage(thread.id, "later");
  first.backend.shutdown();
  await new Promise(resolve => setTimeout(resolve, 20));
  mkdirSync(join(thread.cwd, ".git"));
  const next = await makeBackend(dir);
  await next.backend.resumeInterrupted();
  expect(next.runnersCreated()).toBe(0);
  expect(next.backend.getEvents(thread.id).some(({ event }) => event.kind === "error" && event.text.includes("outside Git"))).toBe(true);
  expect(next.queued(thread.id)).toEqual(["later"]);
  expect(next.backend.getQueue(thread.id).paused).toBeTruthy();
  next.backend.shutdown();
});
