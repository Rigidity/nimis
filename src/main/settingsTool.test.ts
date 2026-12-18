import { expect, it } from "vitest";
import { makeProject, waitFor } from "../test/helpers";
import { nimisMcp } from "./mcp";
import type { LinkRecord } from "./links";

async function setUp() {
  const t = await makeProject();
  const start = async (permissionMode: "default" | "plan" | "bypassPermissions" = "default") => {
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
  await expect(t.call({ threadId: worker, pr: "acme/app#8", prConflicts: false, userRequested: true })).rejects.toThrow(/PR linked/);
  expect((await t.call({ threadId: worker, pr: "ACME/app#7", prConflicts: false, autoSettle: false, userRequested: true })).thread)
    .toEqual({ threadId: worker, autoSettle: false, pr: "acme/app#7", prConflicts: false });
  expect(t.thread(worker)!.autoSettle).toBe(false);
  expect((await t.call({ threadId: worker, pr: "acme/app#7" })).thread).toMatchObject({ prConflicts: false });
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
  const hidden = t.store.createPrivateAssistant("Private", "claude", "claude-haiku-5-5");
  await expect(t.call({ threadId: hidden.id, autoSettle: false, userRequested: true })).rejects.toThrow(/unavailable/i);
  expect(t.backend.getSettings().wakeAlarms).toBe(false);
  t.backend.shutdown();
});
