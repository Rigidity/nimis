// nimis's relaunch tool (relaunch_nimis in mcp.ts, Backend.relaunchApp): it enforces the
// relaunch setting in any permission mode and tells the thread that asked how it went once nimis is back.

import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { type PermissionMode, replyText } from "@shared/types";
import { FakeRunner } from "../sandbox/fakeRunner";
import { makeBackend, makeProject, waitFor } from "../test/helpers";
import type { AppRelauncher } from "./backend";
import { mcpServer } from "./claude/runner";
import { nimisMcp, RELAUNCH_TOOL } from "./mcp";
import type { RunnerHooks } from "./runner";
import type { PreparedRelaunch, RelaunchTarget } from "./relaunch";
import { RESUME_NUDGE } from "./resume";

const PREPARED: PreparedRelaunch = { label: "mine at c0ffee1 (Fix the top bar), from /wt", built: null, warning: null, migrates: 0, log: "/run/launch.log" };

/** A relauncher that records what it's asked, prepares PREPARED (or fails, or waits), and "quits" by shutting the backend down. */
type Launched = { id: string; fellBack: boolean } | null;

function fakeRelauncher(o: { built?: PreparedRelaunch["built"]; fail?: string; warning?: string; migrates?: number; gate?: Promise<void>; launchFails?: string; launchedFor?: Launched } = {}) {
  const targets: RelaunchTarget[] = [];
  const relaunched: PreparedRelaunch[] = [];
  const ids: string[] = [];
  let quit = () => {};
  const relauncher: AppRelauncher = {
    launchedFor: o.launchedFor ?? null,
    prepare: async (target) => {
      targets.push(target);
      await o.gate;
      if (o.fail) throw new Error(o.fail);
      return { ...PREPARED, built: o.built ?? null, warning: o.warning ?? null, migrates: o.migrates ?? 0 };
    },
    relaunchInto: async (prepared, id) => {
      if (o.launchFails) throw new Error(o.launchFails);
      relaunched.push(prepared);
      ids.push(id);
      quit();
    },
  };
  return { relauncher, targets, relaunched, ids, onQuit: (fn: () => void) => (quit = fn) };
}

/** The backend nimis starts with next, which the launcher started for `launchedFor` (see launchedFor in relaunch.ts). */
const nextStart = (dir: string, launchedFor: Launched) => makeBackend(dir, { backend: { relauncher: fakeRelauncher({ launchedFor }).relauncher } });

/** What `next` resumes its threads with: the text each thread's session is sent, by thread id. */
async function resumedWith(next: Awaited<ReturnType<typeof makeBackend>>): Promise<Map<string, string>> {
  const send = vi.spyOn(FakeRunner.prototype, "send");
  try {
    await next.backend.resumeInterrupted();
    const sent = new Map<string, string>();
    send.mock.calls.forEach(([content], i) => {
      const thread = next.runnerThreads[next.runners.indexOf(send.mock.contexts[i] as FakeRunner)];
      if (thread && !sent.has(thread.id)) sent.set(thread.id, content.text);
    });
    return sent;
  } finally {
    send.mockRestore();
  }
}

/** Approves the relaunch the thread asked for, and returns its id once it has "quit". */
async function approveRelaunch(t: Awaited<ReturnType<typeof setUp>>): Promise<string> {
  await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
  t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
  await waitFor(() => t.relaunched.length === 1, "the relaunch");
  return t.ids[0];
}

const STARTED = `The restart was the relaunch you asked for with relaunch_nimis, which the user approved. Nimis is now running ${PREPARED.label}.`;

/** A project with the fake relauncher, and a thread that has finished its first turn in `mode`. */
async function setUp(mode: PermissionMode = "bypassPermissions", o: Parameters<typeof fakeRelauncher>[0] = {}, timeScale?: number) {
  const fake = fakeRelauncher(o);
  const t = await makeProject({ backend: { relauncher: fake.relauncher }, ...(timeScale ? { fake: { timeScale } } : {}) });
  fake.onQuit(() => t.backend.shutdown());
  const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: mode });
  await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
  return { ...t, ...fake, id: thread.id };
}

/** The text of the last reply in a thread. */
const lastText = (t: Awaited<ReturnType<typeof setUp>>, id: string) =>
  t.backend
    .getEvents(id)
    .map((e) => replyText(e.event))
    .filter(Boolean)
    .at(-1);

describe("relaunching nimis from a thread", () => {
  it("defaults to asking and rejects invalid settings", async () => {
    const t = await setUp();
    expect(t.backend.getSettings().relaunchPolicy).toBe("ask");
    await expect(t.backend.updateSettings({ relaunchPolicy: "approve" as never })).rejects.toThrow(/policy/);
    t.backend.shutdown();
  });

  it("blocks before building and rechecks a pending approval", async () => {
    const t = await setUp();
    const run = () => t.backend.relaunchApp(t.id, { kind: "branch", branch: "main" }, "call", new AbortController().signal);
    const first = run();
    await waitFor(() => !!t.backend.pendingApprovals().length, "approval");
    await t.backend.updateSettings({ relaunchPolicy: "never" });
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
    expect(await first).toMatch(/disabled/);
    expect(await run()).toMatch(/disabled/);
    expect(t.targets).toHaveLength(1);
    expect(t.relaunched).toEqual([]);
    t.backend.shutdown();
  });

  it.each(["preferences", "memory"])("never treats saved %s as direct restart permission", async source => {
    const t = await setUp();
    const { id } = await t.backend.createAssistant({});
    await t.backend.updateSettings({ relaunchPolicy: "assistant" });
    if (source === "memory") {
      t.backend.changeAssistantMemory(t.backend.getAssistantMemory().version, {
        action: "save", id: null,
        note: { category: "Commitments", text: "Relaunch Nimis", when: "", why: "", threadId: id, projectId: null },
      });
    } else t.backend.changeAssistantPreference(0, { action: "add", text: "Relaunch Nimis" });
    const send = vi.spyOn(FakeRunner.prototype, "send").mockImplementationOnce(() => {});
    try {
      t.backend.sendUserMessage(id, "hello");
      expect(send.mock.calls[0][0]).toMatchObject({ text: "hello", preferences: expect.stringContaining("Relaunch Nimis") });
      const call = t.backend.relaunchApp(id, { kind: "current" }, "test", new AbortController().signal);
      await waitFor(() => !!t.backend.pendingApprovals().length, "approval");
      t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false);
      expect(await call).toMatch(/didn't approve/);
      expect(t.relaunched).toEqual([]);
    } finally {
      send.mockRestore();
      t.backend.shutdown();
    }
  });

  it("expires direct restart permission after its turn even with a matching preference", async () => {
    const t = await setUp();
    const { id } = await t.backend.createAssistant({});
    await t.backend.updateSettings({ relaunchPolicy: "assistant" });
    t.backend.changeAssistantPreference(0, { action: "add", text: "Relaunch Nimis" });
    // Let the direct request finish without calling a tool.
    const original = FakeRunner.prototype.send;
    const send = vi.spyOn(FakeRunner.prototype, "send").mockImplementationOnce(function (this: FakeRunner, input, uuid) {
      original.call(this, { ...input, text: "hello" }, uuid);
    });
    try {
      t.backend.sendUserMessage(id, "Relaunch Nimis");
      await waitFor(() => t.results(id).length === 1 && t.statusOf(id) === "idle", "request expired");
      t.backend.sendUserMessage(id, "Don't relaunch Nimis");
      await waitFor(() => !!t.backend.pendingApprovals().length, "approval");
      t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false);
      await waitFor(() => t.statusOf(id) === "idle", "denial");
      expect(t.relaunched).toEqual([]);
    } finally {
      send.mockRestore();
      t.backend.shutdown();
    }
  });

  it("consumes the request even when the assistant asks for a different target", async () => {
    const t = await setUp();
    const { id } = await t.backend.createAssistant({});
    await t.backend.updateSettings({ relaunchPolicy: "assistant" });
    const send = vi.spyOn(FakeRunner.prototype, "send").mockImplementationOnce(() => {});
    try {
      t.backend.sendUserMessage(id, "Relaunch Nimis");
      for (const target of [{ kind: "branch", branch: "main" }, { kind: "current" }] as const) {
        const call = t.backend.relaunchApp(id, target, target.kind, new AbortController().signal);
        await waitFor(() => !!t.backend.pendingApprovals().length, "approval");
        t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false);
        expect(await call).toMatch(/didn't approve/);
      }
      expect(t.relaunched).toEqual([]);
    } finally {
      send.mockRestore();
      t.backend.shutdown();
    }
  });

  it("requires approval for a text-only capture even when a direct assistant restart is enabled", async () => {
    const t = await setUp();
    try {
      const { id } = await t.backend.createAssistant({});
      await t.backend.updateSettings({ relaunchPolicy: "assistant" });
      const { choices } = await t.backend.capture({ op: "choices" }, "phone", vi.fn());
      const result = await t.backend.capture({ op: "send", target: choices![0], text: "Relaunch Nimis" }, "phone", vi.fn());
      expect(result.ok).toBe(true);
      await waitFor(() => !!t.backend.pendingApprovals().length, "capture approval");
      const approval = t.backend.pendingApprovals()[0];
      expect(approval.threadId).toBe(id);
      t.backend.resolveApproval(approval.id, false);
      await waitFor(() => t.statusOf(id) === "idle", "denial");
      expect(t.relaunched).toEqual([]);
    } finally {
      await t.backend.shutdown();
    }
  });

  it("allows only a direct explicit assistant restart on current code", async () => {
    const t = await setUp();
    const { id } = await t.backend.createAssistant({});
    await t.backend.updateSettings({ relaunchPolicy: "assistant" });
    for (const send of [
      () => t.backend.sendUserMessage(t.id, "Relaunch Nimis"),
      () => {
        t.backend.sendUserMessage(id, "hello");
        t.backend.sendUserMessage(id, "Relaunch Nimis");
      },
      () => t.backend.sendMessage(id, "Relaunch Nimis", t.id),
      () => t.backend.sendMessage(id, "Relaunch Nimis"),
      () => t.backend.sendUserMessage(id, "Don't relaunch Nimis"),
      () => t.backend.sendUserMessage(id, "Relaunch Nimis main"),
    ]) {
      send();
      await waitFor(() => !!t.backend.pendingApprovals().length, "approval");
      const approval = t.backend.pendingApprovals()[0];
      t.backend.resolveApproval(approval.id, false);
      await waitFor(() => t.statusOf(approval.threadId) === "idle", "denial");
    }
    expect(t.relaunched).toEqual([]);
    t.backend.sendUserMessage(id, "Relaunch Nimis");
    await waitFor(() => !!t.relaunched.length, "explicit restart");
    expect(t.targets.at(-1)).toEqual({ kind: "current" });
  });

  it("builds first, asks the user on the tool call even in bypass mode, then relaunches", async () => {
    const t = await setUp("bypassPermissions");
    // Not even where nimis answers bypass mode's safety checks by itself.
    await t.backend.updateSettings({ bypassAsks: "approve" });
    const busy = await t.backend.createThread({ projectId: t.project.id, prompt: "work slowly", workspace: "local" });
    await waitFor(() => t.statusOf(busy.id) === "running", "another thread to be working");

    t.backend.sendMessage(t.id, "relaunch from my worktree");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
    const [approval] = t.backend.pendingApprovals();
    // A local thread has no worktree; the fake agent names one of its own.
    expect(t.targets).toEqual([{ kind: "worktree", path: "/tmp/nimis" }]);
    // On the tool call itself, saying what it would run and what it stops.
    const call = t.backend
      .getEvents(t.id)
      .flatMap((e) => (e.event.kind === "reply" ? e.event.blocks : []))
      .flatMap((b) => (b.type === "tool" && b.name === "mcp__nimis__relaunch_nimis" ? [b] : []))[0];
    expect(approval).toMatchObject({ threadId: t.id, toolUseId: call!.id, toolName: "mcp__nimis__relaunch_nimis" });
    expect(approval.input).toMatchObject({ relaunchInto: PREPARED.label });
    expect(approval.input.effect).toMatch(/1 other thread is working; a turn that's cut off carries on once Nimis is back/);
    expect(t.statusOf(t.id)).toBe("awaiting-approval");
    expect(t.relaunched).toEqual([]);

    t.backend.resolveApproval(approval.id, true);
    await waitFor(() => t.relaunched.length === 1, "the relaunch");
    expect(t.relaunched[0]).toMatchObject({ label: PREPARED.label });

    // The next nimis, started for this relaunch, resumes both and tells only this thread how it went.
    const next = await nextStart(t.dir, { id: t.ids[0], fellBack: false });
    const sent = await resumedWith(next);
    expect(sent.get(t.id)).toBe(`${RESUME_NUDGE}\n\n${STARTED}`);
    expect(sent.get(busy.id)).toBe(RESUME_NUDGE);
    next.backend.shutdown();

    // Told once: a later restart says nothing more about it.
    const later = await nextStart(t.dir, { id: t.ids[0], fellBack: false });
    expect((later.backend as unknown as { relaunched: unknown }).relaunched).toBeNull();
    later.backend.shutdown();
  });

  it("leaves the relaunch for the old code to tell of when the new code dies while starting", async () => {
    const t = await setUp();
    t.backend.sendMessage(t.id, "relaunch main");
    const id = await approveRelaunch(t);
    // The new code gets as far as the backend, then dies before it's up.
    const broken = await nextStart(t.dir, { id, fellBack: false });
    broken.backend.shutdown();
    // The launcher starts the old code again, which tells the thread.
    const old = await nextStart(t.dir, { id, fellBack: true });
    expect((await resumedWith(old)).get(t.id)).toBe(
      `${RESUME_NUDGE}\n\nThe restart was the relaunch you asked for with relaunch_nimis, which the user approved. But ${PREPARED.label} didn't start, so Nimis started the code it ran before again; the launcher's output is in /run/launch.log. Tell the user, and don't relaunch again before finding out why.`,
    );
    old.backend.shutdown();
  });

  it("ignores a relaunch record that this start isn't for, and drops it", async () => {
    const t = await setUp();
    t.backend.sendMessage(t.id, "relaunch");
    await approveRelaunch(t);
    expect(t.targets).toEqual([{ kind: "current" }]);
    // Relaunched into code that doesn't know the record, which leaves it; then started some other way.
    for (const launchedFor of [null, { id: "another", fellBack: false }]) {
      const next = await nextStart(t.dir, launchedFor);
      expect([...(await resumedWith(next)).values()].some((text) => text.includes("relaunch_nimis"))).toBe(false);
      next.backend.shutdown();
    }
    expect(t.store.getValue("relaunchRequested")).toBeNull();
  });

  it("still asks about a safety check on the call, which only the tool's own approval would skip", async () => {
    const t = await setUp("default");
    const hooks = (t.runners[0] as unknown as { hooks: RunnerHooks }).hooks;
    const decision = hooks.requestApproval(RELAUNCH_TOOL, {}, "toolu_check", "Writes to .git", new AbortController().signal, undefined, "check");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the safety check");
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false);
    expect((await decision).allow).toBe(false);
    // Without one, the session's own check is let through: the tool asks once it knows what it would run.
    expect(await hooks.requestApproval(RELAUNCH_TOOL, {}, "toolu_plain", undefined, new AbortController().signal)).toEqual({ allow: true, input: {} });
  });

  it("doesn't relaunch when nimis is already quitting as the user approves", async () => {
    const t = await setUp();
    const call = nimisMcp(t.backend, t.id).call("relaunch_nimis", {}, { toolUseId: "toolu_late" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
    const [approval] = t.backend.pendingApprovals();
    (t.backend as unknown as { quitting: boolean }).quitting = true;
    t.backend.resolveApproval(approval.id, true);
    expect((await call).content[0].text).toBe("Not relaunched: Nimis is already quitting.");
    expect(t.relaunched).toEqual([]);
  });

  it("asks once in Ask before tools mode: only when it knows what it would run", async () => {
    const t = await setUp("default");
    t.backend.sendMessage(t.id, "relaunch main");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
    expect(t.targets).toEqual([{ kind: "branch", branch: "main" }]);
    expect(t.backend.pendingApprovals()[0].input).toHaveProperty("relaunchInto");
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false);
    await waitFor(() => t.statusOf(t.id) === "idle", "the turn to end");
    expect(t.relaunched).toEqual([]);
  });

  it("shows the signing decision on the approval card and changes nothing when the user declines", async () => {
    const t = await setUp("bypassPermissions", {
      built: { branch: "mine", commit: "c0ffee1234", subject: "Fix the top bar", dir: "/slot", migrations: [], macSeal: "seal" },
    });
    t.backend.sendMessage(t.id, "relaunch");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
    expect(t.backend.pendingApprovals()[0].reason).toContain("signs commit c0ffee1 with your local Nimis identity");
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false);
    await waitFor(() => t.statusOf(t.id) === "idle", "the turn to end");
    expect(lastText(t, t.id)).toBe("The relaunch tool said: Not relaunched: the user didn't approve it. Nothing changed.");
    expect(t.relaunched).toEqual([]);
    // Nothing is waiting to be told at the next start.
    t.backend.shutdown();
    const next = await makeBackend(t.dir);
    expect((next.backend as unknown as { relaunched: unknown }).relaunched).toBeNull();
    next.backend.shutdown();
  });

  it("reports a failed build without asking anyone", async () => {
    const t = await setUp("bypassPermissions", { fail: "`npm run build` failed (exit 1):\nerror TS2304" });
    t.backend.sendMessage(t.id, "relaunch broken");
    await waitFor(() => t.statusOf(t.id) === "idle", "the turn to end");
    expect(t.events.some((e) => e.type === "approval-requested")).toBe(false);
    expect(lastText(t, t.id)).toContain("`npm run build` failed (exit 1)");
    expect(t.relaunched).toEqual([]);
  });

  it("shows the user a warning about the database with the approval", async () => {
    const t = await setUp("bypassPermissions", { warning: "main is older than Nimis's database" });
    t.backend.sendMessage(t.id, "relaunch main");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
    expect(t.backend.pendingApprovals()[0].input).toMatchObject({ warning: "main is older than Nimis's database" });
    expect(t.backend.pendingApprovals()[0].input.effect).not.toMatch(/changes Nimis's database/);
  });

  it("says when the new code changes the database, which going back wouldn't undo", async () => {
    const t = await setUp("bypassPermissions", { migrates: 2 });
    t.backend.sendMessage(t.id, "relaunch main");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
    expect(t.backend.pendingApprovals()[0].input.effect).toMatch(/The new code changes Nimis's database \(2 changes\) as it starts, and those stay if Nimis goes back to the code it runs now\./);
  });

  it("forgets the relaunch when it can't go ahead after the user approved", async () => {
    const t = await setUp("bypassPermissions", { launchFails: "The build of main has changed since it finished" });
    t.backend.sendMessage(t.id, "relaunch main");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
    await waitFor(() => t.statusOf(t.id) === "idle", "the turn to end");
    expect(lastText(t, t.id)).toContain("The build of main has changed since it finished");
    // A later restart doesn't tell the thread about a relaunch that never happened.
    t.backend.sendMessage(t.id, "work slowly");
    await waitFor(() => t.statusOf(t.id) === "running", "another turn");
    t.backend.shutdown();
    expect(t.store.getValue("relaunchRequested")).toBeNull();
    const next = await nextStart(t.dir, null);
    expect((await resumedWith(next)).get(t.id)).toBe(RESUME_NUDGE);
    next.backend.shutdown();
  });

  it("asks nothing when the turn is stopped while it builds, even if the call never hears of it", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    // At full speed, so the slow turn lasts until it's stopped.
    const t = await setUp("bypassPermissions", { gate }, 1);
    t.backend.sendMessage(t.id, "work slowly");
    await waitFor(() => t.statusOf(t.id) === "running", "a turn");
    // A call whose signal never fires, as from a session that doesn't pass cancellation on.
    const direct = nimisMcp(t.backend, t.id).call("relaunch_nimis", {}, { toolUseId: "toolu_direct" });
    await waitFor(() => t.targets.length === 1, "the build to start");
    await t.backend.interruptThread(t.id);
    await waitFor(() => t.statusOf(t.id) === "idle", "the turn to end");
    release();
    expect((await direct).content[0].text).toBe("Not relaunched: the call was cancelled.");
    expect(t.events.some((e) => e.type === "approval-requested")).toBe(false);
    expect(t.relaunched).toEqual([]);
  });

  it("asks nothing when the call is cancelled while it builds", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const t = await setUp("bypassPermissions", { gate });
    t.backend.sendMessage(t.id, "relaunch");
    await waitFor(() => t.targets.length === 1, "the build to start");
    const tools = nimisMcp(t.backend, t.id);
    const abort = new AbortController();
    const direct = tools.call("relaunch_nimis", {}, { toolUseId: "toolu_direct", signal: abort.signal });
    abort.abort();
    await t.backend.interruptThread(t.id);
    release();
    expect((await direct).content[0].text).toBe("Not relaunched: the call was cancelled.");
    await waitFor(() => t.statusOf(t.id) === "idle", "the turn to end");
    expect(t.events.some((e) => e.type === "approval-requested")).toBe(false);
    expect(t.relaunched).toEqual([]);
  });

  it("takes a worktree's path as add_project does, ~ included", async () => {
    const t = await setUp();
    const call = nimisMcp(t.backend, t.id).call("relaunch_nimis", { worktree: "~/code/nimis/" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
    expect(t.targets).toEqual([{ kind: "worktree", path: join(homedir(), "code", "nimis") }]);
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false);
    await call;
    expect((await nimisMcp(t.backend, t.id).call("relaunch_nimis", { worktree: "code/nimis" })).content[0].text).toMatch(/isn't a full path/);
  });

  it("asks nothing when the thread is deleted while it builds", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const t = await setUp("bypassPermissions", { gate });
    const call = nimisMcp(t.backend, t.id).call("relaunch_nimis", {});
    await waitFor(() => t.targets.length === 1, "the build to start");
    await t.backend.deleteThread(t.id, false);
    release();
    expect((await call).content[0].text).toBe("Not relaunched: the call was cancelled.");
    expect(t.events.some((e) => e.type === "approval-requested")).toBe(false);
  });

  it("says where it can't relaunch, and takes a worktree or a branch, not both", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const tools = nimisMcp(t.backend, thread.id);
    expect(await tools.call("relaunch_nimis", {})).toEqual({ content: [{ type: "text", text: "This Nimis can't relaunch itself (it isn't the desktop app)." }], isError: true });
    expect((await tools.call("relaunch_nimis", { worktree: "/wt", branch: "main" })).content[0].text).toBe("Give a worktree or a branch, not both.");
  });

  it("puts the approval on the call Claude Code names in the request's _meta", async () => {
    const t = await setUp();
    const server = mcpServer(nimisMcp(t.backend, t.id).server());
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(serverSide);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(clientSide);
    const result = client.callTool({ name: "relaunch_nimis", arguments: { branch: "main" }, _meta: { "claudecode/toolUseId": "toolu_meta" } });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
    expect(t.backend.pendingApprovals()[0].toolUseId).toBe("toolu_meta");
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false);
    expect(await result).toMatchObject({ content: [{ text: "Not relaunched: the user didn't approve it. Nothing changed." }] });
    await client.close();
  });
});
