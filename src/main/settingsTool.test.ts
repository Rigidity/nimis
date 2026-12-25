import { expect, it, vi } from "vitest";
import { NO_PROJECT } from "@shared/types";
import { withhold, makeProject, waitFor } from "../test/helpers";
import { nimisMcp } from "./mcp";
import type { LinkRecord } from "./links";

async function setUp() {
  const t = await makeProject();
  const start = async (permissionMode: "auto" | "plan" | "bypassPermissions" = "auto") => {
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode });
    await waitFor(() => t.statusOf(id) === "idle", "ready");
    return id;
  };
  const self = await start();
  const call = async (input: Record<string, unknown>, from = self) => {
    const result = await nimisMcp(t.backend, from).call("change_settings", input);
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  // Changes need a turn, as other shared changes do; the tests call between turns.
  await expect(call({ wakeAlarms: true, userRequested: true })).rejects.toThrow(/during a turn/);
  vi.spyOn(t.backend as unknown as { inTurn(id: string): boolean }, "inTurn").mockReturnValue(true);
  return { ...t, self, start, call };
}

it("turns providers on and off, keeping at least one, and merges quiet hours", async () => {
  const t = await setUp();
  expect(await t.call({ providers: { codex: true }, userRequested: true })).toMatchObject({ providers: ["claude", "codex"] });
  expect(await t.call({ providers: { claude: false }, userRequested: true })).toMatchObject({ providers: ["codex"] });
  await expect(t.call({ providers: { codex: false }, userRequested: true })).rejects.toThrow(/at least one/);
  expect(t.backend.getSettings().providers).toEqual(["codex"]);
  await t.call({ providers: { claude: true }, userRequested: true });
  const before = t.backend.getSettings().phoneQuietHours;
  expect((await t.call({ quietHours: { enabled: true }, userRequested: true })).quietHours).toEqual({ ...before, enabled: true });
  await expect(t.call({ quietHours: { start: before.end, end: before.end }, userRequested: true })).rejects.toThrow(/two different times/);
  expect(await t.call({ resolveConflicts: false, autoSettleMerged: false, userRequested: true })).toMatchObject({ resolveConflicts: false, autoSettleMerged: false });
  t.backend.shutdown();
});

it("changes a PR's conflict resolution and a thread's auto-settle, even above the caller's mode", async () => {
  const t = await setUp();
  const worker = await t.start("bypassPermissions");
  const link: LinkRecord = { id: "pr", threadId: worker, kind: "github-pr", ref: "acme/app#7", url: null, role: "implementing", source: "agent",
    title: null, state: "open", pr: null, createdAt: 1, updatedAt: 1, dismissed: false };
  t.store.saveLink(link);
  t.store.saveLink({ ...link, id: "review", ref: "acme/app#9", role: "reviewing" });
  await expect(t.call({ threadId: worker, pr: "acme/app#8", prConflicts: false, userRequested: true })).rejects.toThrow(/PR that thread implements/);
  // A PR it only reviews is refused before anything else in the call is saved.
  const alarms = t.backend.getSettings().wakeAlarms;
  await expect(t.call({ wakeAlarms: !alarms, threadId: worker, pr: "acme/app#9", prConflicts: false, userRequested: true })).rejects.toThrow(/PR that thread implements/);
  expect(t.backend.getSettings().wakeAlarms).toBe(alarms);
  // A PR's setting only pauses or resumes the default, so it can't be turned on while the default is off.
  await t.call({ resolveConflicts: false, userRequested: true });
  await expect(t.call({ threadId: worker, pr: "acme/app#7", prConflicts: true, userRequested: true })).rejects.toThrow(/resolveConflicts first/);
  expect((await t.call({ threadId: worker, pr: "acme/app#7" })).thread).toMatchObject({ prConflicts: false });
  expect((await t.call({ threadId: worker, pr: "ACME/app#7", prConflicts: false, autoSettle: false, resolveConflicts: true, userRequested: true })).thread)
    .toEqual({ threadId: worker, autoSettle: false, hideFromComputers: false, questions: "ask", pr: "acme/app#7", prConflicts: false });
  expect(t.thread(worker)!.autoSettle).toBe(false);
  expect((await t.call({ threadId: worker, pr: "acme/app#7", prConflicts: true, userRequested: true })).thread).toMatchObject({ prConflicts: true });
  // An attempt interrupted by a restart blocks it until resumed, and the tool says so.
  t.store.claimConflict("acme/app#7", worker);
  t.store.recoverConflicts();
  expect((await t.call({ threadId: worker, pr: "acme/app#7" })).thread).toMatchObject({ prConflicts: false, prConflictsStopped: "blocked" });
  expect((await t.call({ threadId: worker, pr: "acme/app#7", prConflicts: true, userRequested: true })).thread).toEqual(expect.objectContaining({ prConflicts: true }));
  expect((await t.call({ threadId: worker, pr: "acme/app#7" })).thread.prConflictsStopped).toBeUndefined();
  t.backend.shutdown();
});

it("hides a thread from other computers and sets the default, like auto-settle", async () => {
  const t = await setUp();
  const worker = await t.start("bypassPermissions");
  expect(await t.call({ threadId: worker })).toMatchObject({ hideThreadsByDefault: false, thread: { hideFromComputers: false } });
  await expect(t.call({ threadId: worker, hideFromComputers: true })).rejects.toThrow(/userRequested/);
  await expect(t.call({ hideFromComputers: true, userRequested: true })).rejects.toThrow(/Give threadId/);
  expect(t.thread(worker)!.hideFromComputers).toBeNull();
  expect((await t.call({ threadId: worker, hideFromComputers: true, userRequested: true })).thread).toMatchObject({ threadId: worker, hideFromComputers: true });
  expect(t.store.isHiddenFromComputers(worker)).toBe(true);
  expect(await t.call({ threadId: worker, hideThreadsByDefault: true, hideFromComputers: false, userRequested: true })).toMatchObject({ hideThreadsByDefault: true, thread: { hideFromComputers: false } });
  expect([worker, t.self].map(id => t.store.isHiddenFromComputers(id))).toEqual([false, true]);
  // Nothing in a refused call is saved.
  const assistant = await t.backend.createAssistant({ permissionMode: "auto" });
  await expect(t.call({ threadId: assistant.id, hideThreadsByDefault: false, hideFromComputers: true, userRequested: true })).rejects.toThrow();
  expect(t.backend.getSettings().hideFromComputers).toBe(true);
  t.backend.shutdown();
});

it("refuses changes from plan mode, without the user's request and for private threads, but still shows them", async () => {
  const t = await setUp();
  const plan = await t.start("plan");
  expect(await t.call({}, plan)).toMatchObject({ attentionMode: "normal" });
  await expect(t.call({ wakeAlarms: true, userRequested: true }, plan)).rejects.toThrow(/plan mode/);
  await expect(t.call({ wakeAlarms: true })).rejects.toThrow(/userRequested/);
  await expect(t.call({ projectId: t.project.id, beads: "write" })).rejects.toThrow(/userRequested/);
  expect(t.store.getProject(t.project.id)?.beads ?? "off").toBe("off");
  const hidden = withhold(t.store, (await t.backend.createThread({ projectId: NO_PROJECT, prompt: "hello", workspace: "local", fromUser: true })).id);
  expect(t.store.getThread(hidden.id)?.privacy).toBe("private");
  await expect(t.call({ threadId: hidden.id, autoSettle: false, userRequested: true })).rejects.toThrow(/unavailable/i);
  expect(t.backend.getSettings().wakeAlarms).toBe(false);
  t.backend.shutdown();
});
