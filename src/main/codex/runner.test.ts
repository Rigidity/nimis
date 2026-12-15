import { ASSISTANT_INSTRUCTIONS } from "../assistant";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Thread } from "@shared/types";
import type { NimisMcp } from "../mcp";
import type { AgentEvent, AgentTool, ApprovalDecision, RunnerHooks } from "../runner";
import { FakeCodexServer } from "./fakeServer";
import { codexInput } from "./events";
import { CodexRunner, codexPolicy, gitDirs, patchInside, readCodexTranscript } from "./runner";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { makeProject, makeRepo, sh, tempDir, waitFor } from "../../test/helpers";

const thread: Thread = {
  id: "t",
  projectId: "p",
  title: "t",
  titleSource: "user",
  titledAtTurn: 0,
  status: "idle",
  workspace: "worktree",
  cwd: "/work/tree",
  links: [],
  worktreePath: "/work/tree",
  branch: "nimis/x",
  sessionId: null,
  provider: "codex",
  model: "gpt-6.3-astra",
  permissionMode: "default",
  effort: "high",
  costUsd: 0,
  error: null,
  position: 0,
  createdAt: 0,
  updatedAt: 0,
  settledAt: null,
  cleanupBlocked: null,
  snoozedUntil: null,
  attentionAt: null,
  forkedFrom: null,
  parentId: null,
  groupId: null,
  autoSettle: null,
  assistant: false,
  headline: null,
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function tool(name: string, extras: Partial<AgentTool> = {}): AgentTool {
  return { name, description: `The ${name} tool.`, shape: { threadId: z.string() }, run: vi.fn(async (args: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: `${name} ran on ${String(args.threadId)}` }] })), ...extras };
}

function setup(
  options: {
    thread?: Partial<Thread>;
    approve?: (name: string, input: Record<string, unknown>, signal: AbortSignal) => Promise<ApprovalDecision>;
    gitDirs?: (cwd: string) => Promise<string[]>;
    goalInstructions?: string;
    nativeGoal?: RunnerHooks["nativeGoal"];
    instructions?: RunnerHooks["sessionInstructions"];
  } = {},
) {
  const server = new FakeCodexServer();
  const events: AgentEvent[] = [];
  const exits: (Error | null)[] = [];
  const tools = [tool("get_thread", { readOnly: true }), tool("send_message")];
  const nimis: NimisMcp = { server: () => ({ name: "nimis", instructions: "Use nimis's tools.", tools }), call: async () => ({ content: [] }) };
  const approvals: { name: string; input: Record<string, unknown>; toolUseId: string; signal: AbortSignal; userOnly?: boolean }[] = [];
  const hooks: RunnerHooks = {
    onEvent: (e) => events.push(e),
    onExit: (e) => exits.push(e),
    requestApproval: (name, input, toolUseId, _reason, signal, _agentId, _safetyCheck, userOnly) => {
      approvals.push({ name, input, toolUseId, signal, userOnly });
      return options.approve ? options.approve(name, input, signal) : Promise.resolve({ allow: true, input });
    },
    nimis,
    sessionInstructions: options.instructions,
    goalInstructions: options.goalInstructions,
    nativeGoal: options.nativeGoal,
  };
  // No git to ask by default, so a test's ticks don't race a git process.
  const runner = new CodexRunner({ ...thread, ...options.thread }, hooks, () => server, options.gitDirs ?? (async () => []));
  const records = () => events.flatMap((e) => (e.type === "record" ? [e.event] : []));
  return { server, runner, events, records, exits, approvals, tools };
}

describe("CodexRunner", () => {
  it("hands the app server's process to the backend to record", async () => {
    const server = new FakeCodexServer();
    const track = vi.fn();
    let given: RunnerHooks["track"];
    const hooks: RunnerHooks = {
      onEvent: () => {},
      onExit: () => {},
      requestApproval: async (_name, input) => ({ allow: true, input }),
      nimis: { server: () => ({ name: "nimis", instructions: "", tools: [] }), call: async () => ({ content: [] }) },
      track,
    };
    const runner = new CodexRunner(thread, hooks, (_cwd, t) => {
      given = t;
      return server;
    }, async () => []);
    expect(given).toBe(track);
    await runner.stop();
  });

  it.each(["codex", "other"])("records the initial %s reading only for the main limit", async (limitId) => {
    const primary = { usedPercent: 40, windowDurationMins: 10080 };
    const server = new FakeCodexServer({ "account/rateLimits/read": () => ({ rateLimits: { limitId, primary } }) });
    const t = await makeProject({ runner: (th, hooks) => new CodexRunner(th, hooks, () => server, async () => []), backend: { findAgent: () => "/opt/codex" } });
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local", provider: "codex" });
    await waitFor(() => !!t.backend.getUsage().codex, "initial reading");
    const expected = { source: "report", at: expect.any(Number), windowId: "seven_day", utilization: 0.4, resetsAt: null };
    expect(t.backend.getCodexHistory(0).snapshots).toEqual(limitId === "codex" ? [expected] : []);
    t.backend.shutdown();
  });

  it("records only distinct requests of the active turn and main plan reports, independently of cost", async () => {
    const server = new FakeCodexServer();
    const t = await makeProject({ runner: (th, hooks) => new CodexRunner(th, hooks, () => server, async () => []), backend: { findAgent: () => "/opt/codex" } });
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local", provider: "codex" });
    await waitFor(() => server.count("turn/start") === 1, "first turn");
    const threadId = "codex-thread";
    const turnId = "turn-a";
    server.notify("turn/started", { threadId, turn: { id: turnId } });
    const request = (totalTokens: number, patch = {}) => server.notify("thread/tokenUsage/updated", {
      threadId, turnId, tokenUsage: { last: { inputTokens: 100, outputTokens: 20 }, total: { totalTokens } }, ...patch,
    });
    request(5000, { threadId: "child" });
    request(5100, { turnId: "older" });
    request(5200, { tokenUsage: { last: { inputTokens: 7 } } });
    request(5300, { tokenUsage: { last: { inputTokens: -1, outputTokens: 9 }, total: { totalTokens: 5300 } } });
    const primary = { usedPercent: 30, windowDurationMins: 300 };
    server.notify("account/rateLimits/updated", { rateLimits: { limitId: "other", primary } });
    expect(t.backend.getCodexHistory(0)).toEqual({ tokens: [], snapshots: [] }); // The initial fake reading already expired.
    request(9000);
    request(9120);
    request(9000);
    expect(t.events.filter((e) => e.type === "codex-tokens-updated")).toHaveLength(2);
    server.notify("account/rateLimits/updated", { rateLimits: { limitId: "codex", primary } });
    server.notify("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
    await tick();
    request(9240);
    const { tokens, snapshots } = t.backend.getCodexHistory(0);
    expect(tokens.reduce((sum, r) => sum + r.input + r.output, 0)).toBe(240);
    expect(snapshots).toEqual([{ source: "report", at: expect.any(Number), windowId: "five_hour", utilization: 0.3, resetsAt: null }]);
    expect(t.backend.getUsageHistory(0)).toEqual([]);
    t.backend.shutdown();
  });

  it("keeps Codex bypass on resume and on the next goal turn", async () => {
    const { server, runner } = setup({ thread: { sessionId: "earlier", permissionMode: "bypassPermissions" }, goalInstructions: "Never merge." });
    runner.send({ text: "test", images: [] }, "m1");
    await tick();
    expect(server.last("thread/resume")).toMatchObject({
      developerInstructions: expect.stringContaining("Never merge."), approvalPolicy: "never", sandbox: "danger-full-access",
    });
    expect(server.last("turn/start")).toMatchObject({ approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
    await runner.stop();
  });

  it("passes approved goal instructions and bypass policy to Codex", async () => {
    const { server, runner } = setup({ thread: { permissionMode: "bypassPermissions" }, goalInstructions: "Never merge." });
    await tick();
    expect(server.last("thread/start")).toMatchObject({
      developerInstructions: expect.stringContaining("Never merge."), approvalPolicy: "never", sandbox: "danger-full-access",
    });
    await runner.stop();
  });

  it("tells the assistant how it works, after how to use nimis's tools", async () => {
    const { server } = setup({ thread: { assistant: true } });
    await tick();
    expect(server.last("thread/start")!.developerInstructions).toBe(`Use nimis's tools.\n\n${ASSISTANT_INSTRUCTIONS}`);
  });

  it("includes current assistant instructions in the Codex resume request", async () => {
    const { server, runner } = setup({ thread: { assistant: true, sessionId: "earlier" } });
    await tick();
    expect(server.last("thread/resume")!.developerInstructions).toContain(ASSISTANT_INSTRUCTIONS);
    await runner.stop();
  });

  it("starts a Codex thread with nimis's tools and the thread's model, and records its id", async () => {
    const { server, records, runner, events } = setup();
    await tick();
    expect(server.requests.map((r) => r.method).slice(0, 2)).toEqual(["initialize", "thread/start"]);
    expect(server.notifications).toEqual(["initialized"]);
    const start = server.last("thread/start")!;
    expect(start).toMatchObject({ cwd: "/work/tree", model: "gpt-6.3-astra", approvalPolicy: "untrusted", sandbox: "workspace-write" });
    expect(start.developerInstructions).toContain("Use nimis's tools.");
    expect(start.developerInstructions).not.toContain(ASSISTANT_INSTRUCTIONS);
    expect(start.dynamicTools).toEqual([
      {
        type: "namespace",
        name: "nimis",
        description: "Use nimis's tools.",
        tools: [
          expect.objectContaining({ type: "function", name: "get_thread", inputSchema: expect.objectContaining({ type: "object", required: ["threadId"] }) }),
          expect.objectContaining({ name: "send_message" }),
        ],
      },
    ]);
    expect(records()).toEqual([{ kind: "session", sessionId: "codex-thread", model: "gpt-6-luna" }]);
    expect(events).toContainEqual({ type: "plan-usage", complete: true, windows: [{ id: "five_hour", utilization: 0.12, resetsAt: 100_000, status: "allowed" }] });
    await runner.stop();
  });

  describe("instructions a resumed session doesn't have", () => {
    /** The sessionInstructions hook, as the backend gives it, keeping what's recorded. */
    const known = (given: string | null) => {
      const hook = { given, recorded: [] as string[], record: (fingerprint: string) => void hook.recorded.push(fingerprint) };
      return hook;
    };
    const firstInput = (server: FakeCodexServer) => (server.last("turn/start")!.input as { text?: string }[])[0]!.text ?? "";
    const finishTurn = async (server: FakeCodexServer) => {
      server.notify("turn/completed", { threadId: server.last("turn/start")!.threadId, turn: { id: "x", status: "completed", durationMs: 1 } });
      await tick();
    };

    it("records the instructions a new session starts with, and tells it nothing more", async () => {
      const hook = known(null);
      const { server, runner } = setup({ instructions: hook, thread: { assistant: true } });
      runner.send({ text: "hi", images: [] }, "m1");
      await tick();
      expect(hook.recorded).toHaveLength(1);
      expect(firstInput(server)).toBe("hi");
      await runner.stop();
    });

    it("sends changed instructions ahead of a resumed session's next message, once", async () => {
      const fresh = known(null);
      const first = setup({ instructions: fresh, thread: { assistant: true } });
      await tick();
      const current = fresh.recorded[0]!;
      await first.runner.stop();

      // Resumed with the same instructions: nothing to say.
      const same = known(current);
      const unchanged = setup({ instructions: same, thread: { assistant: true, sessionId: "earlier" } });
      unchanged.runner.send({ text: "hi", images: [] }, "m1");
      await tick();
      expect(firstInput(unchanged.server)).toBe("hi");
      expect(same.recorded).toEqual([]);
      await unchanged.runner.stop();

      // Resumed after they changed: told once, before the message, and the new ones recorded.
      const stale = known("an-older-version");
      const { server, runner } = setup({ instructions: stale, thread: { assistant: true, sessionId: "earlier" } });
      runner.send({ text: "hi", images: [] }, "m1");
      await tick();
      const input = server.last("turn/start")!.input as { text: string }[];
      expect(input).toHaveLength(2);
      expect(input[0]!.text).toMatch(/^From Nimis: the instructions Nimis gives you have changed/);
      expect(input[0]!.text).toContain(ASSISTANT_INSTRUCTIONS);
      expect(input[1]!.text).toBe("hi");
      expect(stale.recorded).toEqual([current]);
      await finishTurn(server);
      runner.send({ text: "again", images: [] }, "m2");
      await tick();
      expect(firstInput(server)).toBe("again");
      await runner.stop();
    });

    it("tells a session from before nimis kept track only when nimis says something of its own", async () => {
      // A plain thread: what it was started with can't be known, and it would hear only about nimis's tools again.
      const plain = known(null);
      const ordinary = setup({ instructions: plain, thread: { sessionId: "earlier" } });
      ordinary.runner.send({ text: "hi", images: [] }, "m1");
      await tick();
      expect(firstInput(ordinary.server)).toBe("hi");
      expect(plain.recorded).toHaveLength(1);
      await ordinary.runner.stop();

      // The assistant: told how it works, since it may never have been.
      const assistant = known(null);
      const { server, runner } = setup({ instructions: assistant, thread: { assistant: true, sessionId: "earlier" } });
      runner.send({ text: "hi", images: [] }, "m1");
      await tick();
      expect(firstInput(server)).toContain(ASSISTANT_INSTRUCTIONS);
      expect(assistant.recorded).toHaveLength(1);
      await runner.stop();
    });
  });

  it("resumes a thread it ran before, without giving its tools again", async () => {
    const { server, runner } = setup({ thread: { sessionId: "earlier" } });
    await tick();
    expect(server.count("thread/start")).toBe(0);
    expect(server.last("thread/resume")).toMatchObject({ threadId: "earlier", cwd: "/work/tree" });
    expect(server.last("thread/resume")).not.toHaveProperty("dynamicTools");
    expect(server.last("thread/resume")!.developerInstructions).not.toContain(ASSISTANT_INSTRUCTIONS);
    await runner.stop();
  });

  it("starts a turn per message, with the policy, model and effort chosen since, and queues one sent mid-turn", async () => {
    const { server, runner } = setup();
    runner.send({ text: "hi", images: [{ mediaType: "image/png", data: "AAAA" }] }, "m1");
    await tick();
    expect(server.last("turn/start")).toMatchObject({
      threadId: "codex-thread",
      clientUserMessageId: "m1",
      input: [
        { type: "image", url: "data:image/png;base64,AAAA" },
        { type: "text", text: "hi", text_elements: [] },
      ],
      model: "gpt-6.3-astra",
      effort: "high",
      approvalPolicy: "untrusted",
      sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/work/tree"], networkAccess: true },
    });
    await runner.setModel("gpt-6-sol");
    await runner.setEffort("low");
    await runner.setPermissionMode("bypassPermissions");
    runner.send({ text: "next", images: [] }, "m2");
    await tick();
    expect(server.count("turn/start")).toBe(1);
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "x", status: "completed", durationMs: 1 } });
    await tick();
    expect(server.count("turn/start")).toBe(2);
    expect(server.last("turn/start")).toMatchObject({ clientUserMessageId: "m2", model: "gpt-6-sol", effort: "low", approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
    await runner.stop();
  });

  it("steers the running turn with a message sent to go next, and queues it if the turn already ended", async () => {
    const { server, runner } = setup();
    runner.send({ text: "go", images: [] }, "m1");
    await tick();
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "turn-a" } });
    runner.send({ text: "also this", images: [] }, "m2", "next");
    await tick();
    expect(server.last("turn/steer")).toMatchObject({ threadId: "codex-thread", expectedTurnId: "turn-a", clientUserMessageId: "m2" });

    server.handle("turn/steer", () => {
      throw new Error("No active turn.");
    });
    runner.send({ text: "late", images: [] }, "m3", "next");
    await tick();
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "turn-a", status: "completed" } });
    await tick();
    expect(server.last("turn/start")).toMatchObject({ clientUserMessageId: "m3" });
    await runner.stop();
  });

  it("compacts on /compact, and interrupts the running turn", async () => {
    const { server, runner, records } = setup();
    runner.send({ text: "/compact", images: [] }, "c1");
    await tick();
    expect(server.last("thread/compact/start")).toEqual({ threadId: "codex-thread" });
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "k" } });
    await runner.interrupt();
    expect(server.last("turn/interrupt")).toEqual({ threadId: "codex-thread", turnId: "k" });
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "k", status: "completed" } });
    await tick();
    expect(records().at(-1)).toMatchObject({ kind: "turn-end", answers: ["c1"] });
    await runner.stop();
  });

  it("ends a turn Codex refused to start as failed, answering its message", async () => {
    const { server, runner, records } = setup();
    server.handle("turn/start", () => {
      throw new Error("The model gpt-9 doesn't exist.");
    });
    runner.send({ text: "hi", images: [] }, "m1");
    await tick();
    await tick();
    expect(records().at(-1)).toEqual({ kind: "turn-end", ok: false, failure: "The model gpt-9 doesn't exist.", durationMs: 0, turns: 0, sessionCostUsd: null, answers: ["m1"] });
    await runner.stop();
  });

  it("asks the user about a command, showing it as the Bash call it is", async () => {
    const { server, runner, approvals, records } = setup({ approve: async () => ({ allow: false, message: "no" }) });
    await tick();
    const { answer } = server.request("item/commandExecution/requestApproval", { threadId: "codex-thread", turnId: "u", itemId: "c1", command: "/bin/zsh -lc 'rm -rf dist'", reason: "Writes outside the sandbox." });
    expect(await answer).toEqual({ id: expect.any(Number), result: { decision: "decline" } });
    expect(approvals).toEqual([expect.objectContaining({ name: "Bash", input: { command: "rm -rf dist" }, toolUseId: "c1" })]);
    expect(records()).toContainEqual(expect.objectContaining({ kind: "reply", blocks: [{ type: "tool", id: "c1", name: "Bash", input: { command: "rm -rf dist" } }] }));
    await runner.stop();
  });

  it("leaves to the user only what goes beyond the sandbox: every ask in Auto and Plan, and widening it", async () => {
    for (const [mode, userOnly] of [["default", false], ["acceptEdits", false], ["auto", true], ["plan", true]] as const) {
      const { server, runner, approvals } = setup({ thread: { permissionMode: mode } });
      await tick();
      await server.request("item/commandExecution/requestApproval", { threadId: "codex-thread", itemId: "c1", command: "ls" }).answer;
      await server.request("item/permissions/requestApproval", { threadId: "codex-thread", itemId: "x", permissions: {} }).answer;
      expect(approvals.map((a) => [a.name, a.userOnly])).toEqual([["Bash", userOnly], ["RequestPermissions", true]]);
      await runner.stop();
    }
  });

  it("withdraws an approval Codex settled by itself, and those left open when the turn ends", async () => {
    const pending: AbortSignal[] = [];
    const { server, runner } = setup({
      approve: (_n, _i, signal) => {
        pending.push(signal);
        return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ allow: false, message: "Cancelled." })));
      },
    });
    await tick();
    const first = server.request("item/fileChange/requestApproval", { threadId: "codex-thread", itemId: "p1" });
    server.request("item/commandExecution/requestApproval", { threadId: "codex-thread", itemId: "c2", command: "ls" });
    await tick();
    server.notify("serverRequest/resolved", { threadId: "codex-thread", requestId: first.id });
    expect(pending.map((s) => s.aborted)).toEqual([true, false]);
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "u", status: "interrupted" } });
    expect(pending.map((s) => s.aborted)).toEqual([true, true]);
    await runner.stop();
  });

  it("runs nimis's tools, asking first for one that changes things", async () => {
    const { server, runner, approvals, tools } = setup();
    await tick();
    const read = await server.request("item/tool/call", { threadId: "codex-thread", callId: "d1", namespace: "nimis", tool: "get_thread", arguments: { threadId: "abc" } }).answer;
    expect(read.result).toEqual({ contentItems: [{ type: "inputText", text: "get_thread ran on abc" }], success: true });
    expect(approvals).toEqual([]);

    const write = await server.request("item/tool/call", { threadId: "codex-thread", callId: "d2", namespace: "nimis", tool: "send_message", arguments: { threadId: "abc" } }).answer;
    expect(write.result).toMatchObject({ success: true });
    expect(approvals).toEqual([expect.objectContaining({ name: "mcp__nimis__send_message", toolUseId: "d2" })]);

    const bad = await server.request("item/tool/call", { threadId: "codex-thread", callId: "d3", namespace: "nimis", tool: "send_message", arguments: { threadId: 4 } }).answer;
    expect(bad.result).toMatchObject({ success: false, contentItems: [{ type: "inputText", text: expect.stringContaining("Invalid arguments") }] });
    expect(tools[1]!.run).toHaveBeenCalledTimes(1);
    await runner.stop();
  });

  it("tells a nimis tool its call's id, and cancels the call when the turn ends", async () => {
    const { server, runner, tools } = setup();
    await tick();
    let signal: AbortSignal | undefined;
    vi.mocked(tools[0]!.run).mockImplementationOnce((_args, call) => {
      expect(call?.toolUseId).toBe("d1");
      signal = call?.signal;
      return new Promise((resolve) => call!.signal!.addEventListener("abort", () => resolve({ content: [{ type: "text", text: "Cancelled." }] })));
    });
    const answer = server.request("item/tool/call", { threadId: "codex-thread", callId: "d1", namespace: "nimis", tool: "get_thread", arguments: { threadId: "abc" } }).answer;
    await tick();
    expect(signal?.aborted).toBe(false);
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "u", status: "interrupted" } });
    expect(signal?.aborted).toBe(true);
    expect((await answer).result).toMatchObject({ contentItems: [{ text: "Cancelled." }] });
    await runner.stop();
  });

  it("doesn't run a nimis tool the user denied", async () => {
    const { server, runner, tools } = setup({ approve: async () => ({ allow: false, message: "Not now." }) });
    await tick();
    const denied = await server.request("item/tool/call", { threadId: "codex-thread", callId: "d1", namespace: "nimis", tool: "send_message", arguments: { threadId: "abc" } }).answer;
    expect(denied.result).toEqual({ contentItems: [{ type: "inputText", text: "Not now." }], success: false });
    expect(tools[1]!.run).not.toHaveBeenCalled();
    await runner.stop();
  });

  it("asks before nimis's tools that change things in Plan and Accept edits too", async () => {
    for (const permissionMode of ["plan", "acceptEdits"] as const) {
      const { server, runner, approvals } = setup({ thread: { permissionMode } });
      await tick();
      await server.request("item/tool/call", { threadId: "codex-thread", callId: "d1", namespace: "nimis", tool: "send_message", arguments: { threadId: "abc" } }).answer;
      expect(approvals.map((a) => a.name), permissionMode).toEqual(["mcp__nimis__send_message"]);
      await runner.stop();
    }
  });

  it("runs Plan threads read-only", async () => {
    const { server, runner } = setup({ thread: { permissionMode: "plan" } });
    runner.send({ text: "look around", images: [] }, "m1");
    await tick();
    expect(server.last("thread/start")).toMatchObject({ sandbox: "read-only", approvalPolicy: "on-request" });
    expect(server.last("turn/start")).toMatchObject({ sandboxPolicy: { type: "readOnly" }, approvalPolicy: "on-request" });
    await runner.stop();
  });

  it("shows a patch's files and diffs on its approval", async () => {
    const { server, runner, approvals } = setup();
    await tick();
    server.notify("item/started", {
      threadId: "codex-thread",
      item: { type: "fileChange", id: "p1", status: "inProgress", changes: [{ path: "/work/tree/a.ts", kind: { type: "update", move_path: null }, diff: "-a\n+b\n" }] },
    });
    const { answer } = server.request("item/fileChange/requestApproval", { threadId: "codex-thread", itemId: "p1" });
    expect((await answer).result).toEqual({ decision: "accept" });
    expect(approvals).toEqual([expect.objectContaining({ name: "ApplyPatch", toolUseId: "p1", input: { changes: [{ path: "/work/tree/a.ts", kind: "update", diff: "-a\n+b\n" }] } })]);
    await runner.stop();
  });

  it("grants the extra permissions Codex asks for only when allowed", async () => {
    const permissions = { network: { enabled: true }, fileSystem: null };
    const denied = setup({ approve: async () => ({ allow: false, message: "no" }) });
    await tick();
    expect((await denied.server.request("item/permissions/requestApproval", { threadId: "codex-thread", itemId: "x", permissions }).answer).result).toEqual({ permissions: {}, scope: "turn" });
    await denied.runner.stop();
    const allowed = setup();
    await tick();
    expect((await allowed.server.request("item/permissions/requestApproval", { threadId: "codex-thread", itemId: "x", permissions }).answer).result).toEqual({
      permissions: { network: { enabled: true } },
      scope: "turn",
    });
    await allowed.runner.stop();
  });

  it("answers a dismissed question with no answers", async () => {
    const { server, runner } = setup({ approve: async () => ({ allow: false, message: "Dismissed." }) });
    await tick();
    const { answer } = server.request("item/tool/requestUserInput", {
      threadId: "codex-thread",
      itemId: "q1",
      questions: [{ id: "db", header: "Database", question: "Which database?", isOther: false, isSecret: false, options: [{ label: "SQLite", description: "" }] }],
    });
    expect((await answer).result).toEqual({ answers: { db: { answers: [] } } });
    await runner.stop();
  });

  it("withdraws open approvals when the session stops or its server goes away", async () => {
    for (const end of ["stop", "crash"] as const) {
      const signals: AbortSignal[] = [];
      const t = setup({
        approve: (_n, _i, signal) => {
          signals.push(signal);
          return new Promise(() => {});
        },
      });
      await tick();
      t.server.request("item/commandExecution/requestApproval", { threadId: "codex-thread", itemId: "c1", command: "ls" });
      await tick();
      if (end === "stop") await t.runner.stop();
      else t.server.crash(new Error("gone"));
      expect(signals.map((s) => s.aborted), end).toEqual([true]);
    }
  });

  it("stops a message sent while the session is still starting, before it starts a turn", async () => {
    const { server, runner, records } = setup();
    runner.send({ text: "hi", images: [] }, "m1");
    await runner.interrupt();
    await tick();
    await tick();
    expect(server.count("turn/start")).toBe(0);
    expect(records().find((r) => r.kind === "turn-end")).toEqual({ kind: "turn-end", ok: false, failure: "Interrupted.", durationMs: 0, turns: 0, sessionCostUsd: null, answers: ["m1"] });
    await runner.stop();
  });

  it("interrupts a turn stopped while it was starting, once Codex says which it is", async () => {
    const { server, runner } = setup();
    let respond!: () => void;
    server.handle("turn/start", () => new Promise((resolve) => (respond = () => resolve({ turn: { id: "turn-z" } }))));
    runner.send({ text: "hi", images: [] }, "m1");
    await tick();
    expect(server.count("turn/start")).toBe(1);
    await runner.interrupt();
    expect(server.count("turn/interrupt")).toBe(0);
    respond();
    await tick();
    expect(server.last("turn/interrupt")).toEqual({ threadId: "codex-thread", turnId: "turn-z" });
    await runner.stop();
  });

  it("closes a steered message with the turn, even if the turn stopped before Codex got to it", async () => {
    const { server, runner, records } = setup();
    runner.send({ text: "go", images: [] }, "m1");
    await tick();
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "turn-a" } });
    server.notify("item/started", { threadId: "codex-thread", item: { type: "userMessage", id: "u1", clientId: "m1", content: [] } });
    runner.send({ text: "also", images: [] }, "m2", "next");
    await tick();
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "turn-a", status: "interrupted" } });
    expect(records().at(-1)).toMatchObject({ kind: "turn-end", answers: ["m1", "m2"] });
    await runner.stop();
  });

  it("ends a turn once Codex has answered its steers: taken ones close with it, turned-down ones go next unless Stop was pressed", async () => {
    const cases = [
      { stop: false, accepted: true, answers: ["m1", "m2"], resent: false },
      { stop: false, accepted: false, answers: ["m1"], resent: true },
      { stop: true, accepted: true, answers: ["m1", "m2"], resent: false },
      { stop: true, accepted: false, answers: ["m1", "m2"], resent: false },
    ];
    for (const c of cases) {
      const { server, runner, records } = setup();
      let answer!: () => void;
      server.handle("turn/steer", () => new Promise((resolve, reject) => (answer = () => (c.accepted ? resolve({ turnId: "turn-a" }) : reject(new Error("no active turn"))))));
      runner.send({ text: "go", images: [] }, "m1");
      await tick();
      server.notify("turn/started", { threadId: "codex-thread", turn: { id: "turn-a" } });
      server.notify("item/started", { threadId: "codex-thread", item: { type: "userMessage", id: "u1", clientId: "m1", content: [] } });
      runner.send({ text: "also", images: [] }, "m2", "next");
      await tick();
      if (c.stop) await runner.interrupt();
      expect(server.count("turn/interrupt"), JSON.stringify(c)).toBe(c.stop ? 1 : 0);
      server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "turn-a", status: c.stop ? "interrupted" : "completed" } });
      await tick();
      // The turn's end waits for Codex to say whether it took m2.
      expect(records().filter((r) => r.kind === "turn-end"), JSON.stringify(c)).toEqual([]);
      // Stop pressed now finds the turn over: there's nothing to interrupt.
      if (c.stop) await runner.interrupt();
      expect(server.count("turn/interrupt")).toBe(c.stop ? 1 : 0);
      answer();
      await tick();
      await tick();
      expect(records().filter((r) => r.kind === "turn-end"), JSON.stringify(c)).toEqual([expect.objectContaining({ answers: c.answers })]);
      expect(server.count("turn/start"), JSON.stringify(c)).toBe(c.resent ? 2 : 1);
      if (c.resent) expect(server.last("turn/start")).toMatchObject({ clientUserMessageId: "m2" });
      await runner.stop();
    }
  });

  it("queues a message sent to go next while the turn's end waits on a steer", async () => {
    const { server, runner } = setup();
    let answer!: () => void;
    server.handle("turn/steer", () => new Promise((resolve) => (answer = () => resolve({ turnId: "turn-a" }))));
    runner.send({ text: "go", images: [] }, "m1");
    await tick();
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "turn-a" } });
    runner.send({ text: "also", images: [] }, "m2", "next");
    await tick();
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "turn-a", status: "completed" } });
    runner.send({ text: "later", images: [] }, "m3", "next");
    await tick();
    expect(server.count("turn/steer")).toBe(1);
    answer();
    await tick();
    await tick();
    expect(server.last("turn/start")).toMatchObject({ clientUserMessageId: "m3" });
    await runner.stop();
  });

  it("ends a held turn at once on Stop, closing its unanswered steers and what was sent to go next meanwhile", async () => {
    const { server, runner, records } = setup();
    let answer!: () => void;
    server.handle("turn/steer", () => new Promise((resolve) => (answer = () => resolve({ turnId: "turn-a" }))));
    runner.send({ text: "go", images: [] }, "m1");
    await tick();
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "turn-a" } });
    server.notify("item/started", { threadId: "codex-thread", item: { type: "userMessage", id: "u1", clientId: "m1", content: [] } });
    runner.send({ text: "also", images: [] }, "m2", "next");
    await tick();
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "turn-a", status: "completed" } });
    runner.send({ text: "later", images: [] }, "m3", "next");
    await tick();
    // Codex hasn't answered the steer (a wedged server): Stop still ends the turn.
    await runner.interrupt();
    expect(records().filter((r) => r.kind === "turn-end")).toEqual([expect.objectContaining({ answers: ["m1", "m2", "m3"] })]);
    answer();
    await tick();
    await tick();
    expect(records().filter((r) => r.kind === "turn-end")).toHaveLength(1);
    expect(server.count("turn/start")).toBe(1);
    expect(server.count("turn/interrupt")).toBe(0);
    await runner.stop();
  });

  it("takes patches inside the thread's folder without asking in Accept edits, and asks about others", async () => {
    const { server, runner, approvals, records } = setup({ thread: { permissionMode: "acceptEdits" } });
    await tick();
    const patch = (id: string, path: string) => {
      server.notify("item/started", { threadId: "codex-thread", item: { type: "fileChange", id, status: "inProgress", changes: [{ path, kind: { type: "add" }, diff: "x\n" }] } });
      return server.request("item/fileChange/requestApproval", { threadId: "codex-thread", itemId: id }).answer;
    };
    expect((await patch("p1", "/work/tree/a.ts")).result).toEqual({ decision: "accept" });
    expect(approvals).toEqual([]);
    expect(records()).toContainEqual(expect.objectContaining({ kind: "reply", blocks: [expect.objectContaining({ id: "p1", name: "ApplyPatch" })] }));
    expect((await patch("p2", "/home/me/.zshrc")).result).toEqual({ decision: "accept" });
    expect(approvals.map((a) => a.toolUseId)).toEqual(["p2"]);
    await runner.stop();
  });

  it("lets a worktree thread's commands write its git folders", async () => {
    const dir = realpathSync(tempDir());
    const repo = makeRepo(join(dir, "repo"));
    sh(repo, "worktree", "add", "-q", join(dir, "wt"), "-b", "wt");
    const { server, runner, records } = setup({ thread: { cwd: join(dir, "wt") }, gitDirs });
    await vi.waitFor(() => expect(records()).toHaveLength(1));
    runner.send({ text: "commit", images: [] }, "m1");
    await tick();
    expect((server.last("turn/start")?.sandboxPolicy as { writableRoots: string[] }).writableRoots).toEqual([join(dir, "wt"), ...(await gitDirs(join(dir, "wt")))]);
    await runner.stop();
  });

  it("doesn't let a Stop meant for a turn that failed to start interrupt the next one", async () => {
    const { server, runner } = setup();
    let fail!: () => void;
    server.handle("turn/start", () => new Promise((_, reject) => (fail = () => reject(new Error("Nope.")))));
    runner.send({ text: "a", images: [] }, "m1");
    await tick();
    await runner.interrupt();
    fail();
    await tick();
    server.handle("turn/start", () => ({ turn: { id: "turn-b" } }));
    runner.send({ text: "b", images: [] }, "m2");
    await tick();
    await tick();
    expect(server.count("turn/interrupt")).toBe(0);
    await runner.stop();
  });

  it("forgets a /compact that failed to start, so the next turn doesn't answer it", async () => {
    const { server, runner, records } = setup();
    server.handle("thread/compact/start", () => {
      throw new Error("Can't compact now.");
    });
    runner.send({ text: "/compact", images: [] }, "c1");
    await tick();
    await tick();
    expect(records().at(-1)).toMatchObject({ kind: "turn-end", ok: false, answers: ["c1"] });
    runner.send({ text: "hi", images: [] }, "m1");
    await tick();
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "x", status: "completed" } });
    expect(records().at(-1)).toMatchObject({ kind: "turn-end", answers: [] });
    await runner.stop();
  });

  it("ignores other threads' turns, and queues a /compact sent to go next rather than steering it in", async () => {
    const { server, runner } = setup();
    runner.send({ text: "go", images: [] }, "m1");
    await tick();
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "turn-a" } });
    runner.send({ text: "/compact", images: [] }, "c1", "next");
    server.notify("turn/completed", { threadId: "a-sub-agent", turn: { id: "other", status: "completed" } });
    await tick();
    expect(server.count("turn/steer")).toBe(0);
    expect(server.count("thread/compact/start")).toBe(0);
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "turn-a", status: "completed" } });
    await tick();
    expect(server.count("thread/compact/start")).toBe(1);
    await runner.stop();
  });

  it("doesn't ask before nimis's tools in a mode that doesn't ask", async () => {
    const { server, runner, approvals } = setup({ thread: { permissionMode: "auto" } });
    await tick();
    await server.request("item/tool/call", { threadId: "codex-thread", callId: "d1", namespace: "nimis", tool: "send_message", arguments: { threadId: "abc" } }).answer;
    expect(approvals).toEqual([]);
    await runner.stop();
  });

  it("asks Codex's questions as nimis's question card, and answers with the user's choices", async () => {
    const { server, runner, approvals } = setup({
      approve: async (_n, input) => ({ allow: true, input: { ...input, answers: { "Which database?": "SQLite" } } }),
    });
    await tick();
    const { answer } = server.request("item/tool/requestUserInput", {
      threadId: "codex-thread",
      itemId: "q1",
      questions: [{ id: "db", header: "Database", question: "Which database?", isOther: true, isSecret: false, options: [{ label: "SQLite", description: "Local." }] }],
    });
    expect((await answer).result).toEqual({ answers: { db: { answers: ["SQLite"] } } });
    expect(approvals[0]).toMatchObject({
      name: "AskUserQuestion",
      input: { questions: [{ question: "Which database?", header: "Database", options: [{ label: "SQLite", description: "Local." }], multiSelect: false }] },
    });
    await runner.stop();
  });

  it("refuses requests it doesn't handle, and declines MCP servers' questions", async () => {
    const { server, runner } = setup();
    await tick();
    expect((await server.request("account/chatgptAuthTokens/refresh", {}).answer).error).toMatchObject({ message: expect.stringContaining("doesn't handle") });
    expect((await server.request("mcpServer/elicitation/request", {}).answer).result).toEqual({ action: "decline", content: null, _meta: null });
    await runner.stop();
  });

  it("reports the server going away as the session failing, and a stop as a clean end", async () => {
    const crashed = setup();
    await tick();
    crashed.server.crash(new Error("Codex's app server exited (code 1)"));
    expect(crashed.exits).toEqual([new Error("Codex's app server exited (code 1)")]);

    const stopped = setup();
    await tick();
    await stopped.runner.stop();
    expect(stopped.exits).toEqual([null]);
    expect(stopped.server.closed).toBe(true);
  });

  it("ends at once, saying why, when Codex isn't installed", async () => {
    const exits: (Error | null)[] = [];
    const runner = new CodexRunner(
      thread,
      { onEvent: () => {}, onExit: (e) => exits.push(e), requestApproval: async () => ({ allow: false, message: "" }), nimis: { server: () => ({ name: "nimis", instructions: "", tools: [] }), call: async () => ({ content: [] }) } },
      () => {
        throw new Error("Codex isn't installed.");
      },
    );
    await tick();
    expect(exits).toEqual([new Error("Codex isn't installed.")]);
    runner.send({ text: "hi", images: [] }, "m1");
    await runner.stop();
  });
});

describe("codexPolicy", () => {
  it("asks before commands in every mode but Auto and Bypass, and writes only the worktree but in Bypass", () => {
    const table = (["default", "acceptEdits", "auto", "plan", "bypassPermissions"] as const).map((mode) => {
      const p = codexPolicy(mode, ["/w"]);
      return [mode, p.approvalPolicy, p.sandbox, p.sandboxPolicy.type];
    });
    expect(table).toEqual([
      ["default", "untrusted", "workspace-write", "workspaceWrite"],
      ["acceptEdits", "untrusted", "workspace-write", "workspaceWrite"],
      ["auto", "on-request", "workspace-write", "workspaceWrite"],
      ["plan", "on-request", "read-only", "readOnly"],
      ["bypassPermissions", "never", "danger-full-access", "dangerFullAccess"],
    ]);
    expect(codexPolicy("default", ["/w"]).sandboxPolicy).toMatchObject({ writableRoots: ["/w"] });
  });
});

describe("gitDirs", () => {
  it("lets a worktree's commits write its own git folder and the repository's objects, refs and logs, but not its config or hooks", async () => {
    const dir = realpathSync(tempDir());
    const repo = makeRepo(join(dir, "repo"));
    sh(repo, "worktree", "add", "-q", join(dir, "wt"), "-b", "wt");
    const git = join(repo, ".git");
    expect(await gitDirs(join(dir, "wt"))).toEqual([join(git, "worktrees", "wt"), join(git, "objects"), join(git, "refs"), join(git, "logs")]);
    expect(await gitDirs(repo)).toEqual([]);
    expect(await gitDirs(dir)).toEqual([]);
  });
});

describe("patchInside", () => {
  it("is true only when every file, and where it moves to, is inside the folder", () => {
    expect(patchInside({ changes: [{ path: "/w/a.ts" }, { path: "src/b.ts", movePath: "/w/c.ts" }] }, "/w")).toBe(true);
    expect(patchInside({ changes: [{ path: "/w/a.ts" }, { path: "/etc/hosts" }] }, "/w")).toBe(false);
    expect(patchInside({ changes: [{ path: "/w/a.ts", movePath: "/w/../x.ts" }] }, "/w")).toBe(false);
    expect(patchInside({ changes: [{ path: "/w2/a.ts" }] }, "/w")).toBe(false);
    expect(patchInside({ changes: [] }, "/w")).toBe(false);
  });
});

describe("codexInput", () => {
  it("sends an image-only message without an empty text part", () => {
    expect(codexInput({ text: "", images: [{ mediaType: "image/jpeg", data: "QQ==" }] })).toEqual([{ type: "image", url: "data:image/jpeg;base64,QQ==" }]);
  });
});

describe("readCodexTranscript", () => {
  it("lists the ids nimis sent with the messages Codex received", async () => {
    const server = new FakeCodexServer({
      "thread/read": () => ({
        thread: {
          turns: [
            { items: [{ type: "userMessage", clientId: "m1" }, { type: "agentMessage", text: "hi" }] },
            { items: [{ type: "userMessage", clientId: null }, { type: "userMessage", clientId: "m2" }] },
          ],
        },
      }),
    });
    expect(await readCodexTranscript("codex-thread", "/work", () => server)).toEqual({ received: new Set(["m1", "m2"]), compactedAt: null });
    expect(server.last("thread/read")).toEqual({ threadId: "codex-thread", includeTurns: true });
    expect(server.closed).toBe(true);
  });

  it("gives up on a server that doesn't answer", async () => {
    const server = new FakeCodexServer({ "thread/read": () => new Promise(() => {}) });
    expect(await readCodexTranscript("t", "/work", () => server, 10)).toEqual({ received: new Set(), compactedAt: null });
    expect(server.closed).toBe(true);
  });

  it("knows nothing when the thread can't be read", async () => {
    const server = new FakeCodexServer({
      "thread/read": () => {
        throw new Error("No such thread.");
      },
    });
    expect(await readCodexTranscript("gone", "/work", () => server)).toEqual({ received: new Set(), compactedAt: null });
  });
});

describe("a Codex thread in the backend", () => {
  it("steers only explicit user denial reasons into the requesting turn without holding up declines", async () => {
    const server = new FakeCodexServer();
    server.handle("turn/start", () => ({ turn: { id: "turn-a" } }));
    server.handle("turn/steer", () => new Promise(() => {}));
    const t = await makeProject({ runner: (th, hooks) => new CodexRunner(th, hooks, () => server, async () => []), backend: { findAgent: () => "/opt/codex" } });
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local", provider: "codex" });
    await waitFor(() => server.count("turn/start") === 1, "the first turn");
    const threadId = "codex-thread";
    server.notify("turn/started", { threadId, turn: { id: "turn-a" } });
    const deny = async (kind: string, reason?: string, turnId = "turn-a") => {
      const { answer } = server.request(`item/${kind}/requestApproval`, { threadId, turnId, itemId: kind, permissions: { network: { enabled: true } } });
      const [request] = t.backend.pendingApprovals();
      t.backend.resolveApproval(request.id, false, reason);
      return (await answer).result;
    };
    expect(await deny("commandExecution", "  use rg instead  ")).toEqual({ decision: "decline" });
    expect(server.last("turn/steer")).toEqual({
      threadId, expectedTurnId: "turn-a", input: codexInput({ text: "Denied Bash: use rg instead", images: [] }),
    });
    server.handle("turn/steer", () => { throw new Error("turn closed"); });
    expect(await deny("fileChange", "leave the file alone")).toEqual({ decision: "decline" });
    expect(await deny("permissions", "stay offline")).toEqual({ permissions: {}, scope: "turn" });
    expect(server.count("turn/steer")).toBe(3);
    expect(await deny("commandExecution", 42 as unknown as string)).toEqual({ decision: "decline" });
    await deny("commandExecution");
    await deny("fileChange", "  ");
    await deny("permissions", "stale", "turn-b");
    expect(server.count("turn/steer")).toBe(3);
    server.notify("turn/completed", { threadId, turn: { id: "turn-a", status: "completed" } });
    await tick();
    expect(server.count("turn/start")).toBe(1);
  });

  it("ends idle, stopped once, when Stop is pressed while a steer waits on Codex", async () => {
    const server = new FakeCodexServer();
    let accept!: () => void;
    server.handle("turn/steer", () => new Promise((resolve) => (accept = () => resolve({ turnId: "turn-a" }))));
    server.handle("turn/start", () => ({ turn: { id: "turn-a" } }));
    server.handle("turn/interrupt", () => {
      setTimeout(() => server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "turn-a", status: "interrupted" } }), 5);
      return {};
    });
    const t = await makeProject({ runner: (th, hooks) => new CodexRunner(th, hooks, () => server, async () => []), backend: { findAgent: () => "/opt/codex" } });
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    const created = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local", provider: "codex" });
    await waitFor(() => server.count("turn/start") === 1, "the first turn");
    const m1 = (server.last("turn/start") as { clientUserMessageId: string }).clientUserMessageId;
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "turn-a" } });
    server.notify("item/started", { threadId: "codex-thread", item: { type: "userMessage", id: "u1", clientId: m1, content: [] } });
    await waitFor(() => t.statusOf(created.id) === "running", "running");
    t.backend.sendMessage(created.id, "also");
    await t.backend.sendQueuedMessage(t.backend.getQueue(created.id).items.at(-1)!.id, "steer");
    await waitFor(() => server.count("turn/steer") === 1, "the steer");
    await t.backend.interruptThread(created.id);
    await new Promise((r) => setTimeout(r, 50));
    accept();
    await waitFor(() => t.statusOf(created.id) === "idle", "idle");
    expect(t.thread(created.id)?.error).toBeNull();
    expect(t.results(created.id)).toHaveLength(1);
    expect(t.backend.getEvents(created.id).filter((e) => e.event.kind === "interrupted")).toHaveLength(1);
    t.backend.shutdown();
  });
});

describe("native assignment goals", () => {
  const threadId = "codex-thread";
  const goal = { threadId, objective: "bounded", tokenBudget: 50000 };
  function native() {
    const report = vi.fn();
    const t = setup({ nativeGoal: report });
    t.server.handle("thread/goal/get", () => ({ goal: null }));
    t.server.handle("thread/goal/set", p => ({ goal: { ...goal, status: p.status } }));
    t.server.handle("thread/goal/clear", () => ({ cleared: true }));
    t.server.handle("turn/start", () => ({ turn: { id: "first" } }));
    t.runner.send({ text: goal.objective, images: [] }, "msg");
    return { ...t, report };
  }

  it("rejects a turn change during goal approval", async () => {
    const { runner, server, tools, approvals } = setup({ approve: async (_, input) => {
      server.notify("turn/started", { threadId, turn: { id: "next" } });
      return { allow: true, input };
    } });
    const start = tool("start_goal", { shape: {} });
    tools.push(start);
    server.handle("turn/start", () => ({ turn: { id: "current" } }));
    runner.send({ text: "start", images: [] }, "msg");
    await tick();
    const call = { threadId, turnId: "current", namespace: "nimis", tool: start.name, arguments: {}, callId: "start" };
    expect(await server.request("item/tool/call", call).answer).toMatchObject({ result: { success: false } });
    expect(approvals).toHaveLength(1);
    expect(start.run).not.toHaveBeenCalled();
    await runner.stop();
  });

  it.each(["goal_delivery_status", "record_bead"])("limits %s to the current worker turn", async name => {
    const { runner, server, tools } = setup({ goalInstructions: "Only this assignment." });
    const status = tool(name, { readOnly: name === "goal_delivery_status", shape: {} });
    tools.push(status);
    server.handle("turn/start", () => ({ turn: { id: "current" } }));
    runner.send({ text: "check", images: [] }, "msg");
    await tick();
    const call = { threadId, turnId: "current", namespace: "nimis", tool: status.name, arguments: {} };
    for (const patch of [{ threadId: "child" }, { turnId: "old" }, { turnId: undefined }])
      expect(await server.request("item/tool/call", { ...call, callId: "bad", ...patch }).answer).toMatchObject({ result: { success: false } });
    expect(status.run).not.toHaveBeenCalled();
    expect(await server.request("item/tool/call", { ...call, callId: "ok" }).answer).toMatchObject({ result: { success: true } });
    await runner.stop();
  });

  it("runs start_goal over Codex dynamic tools under a grant without prompting", async () => {
    const server = new FakeCodexServer();
    const { backend, project } = await makeProject({
      runner: (th, hooks) => new CodexRunner(th, hooks, () => th.assistant ? server : new FakeCodexServer(), async () => []),
      backend: { findAgent: () => "/opt/codex" },
    });
    await backend.updateSettings({ providers: ["claude", "codex"] });
    const owner = await backend.createAssistant({ provider: "codex", permissionMode: "default" });
    const limits = { projectId: project.id, slots: 2, limit: 2, minutes: 10 };
    await backend.goals.setGrant({ ...limits, assistantId: owner.id, provider: owner.provider, permissionMode: "default", publishing: "local", projectAgents: false }, "");
    server.handle("turn/start", () => ({ turn: { id: "current" } }));
    backend.sendUserMessage(owner.id, "Start a goal to check the tests and documentation.");
    await waitFor(() => !!server.last("turn/start"), "assistant started");
    const input = { ...limits, repo: "", scope: "Check the project", issues: [], exclude: [], native: false,
      general: { tasks: ["Check tests", "Check docs"], constraints: "Local", criteria: "Report results" } };
    const call = { threadId, turnId: "current", namespace: "nimis", tool: "start_goal", arguments: { input } };
    for (const patch of [{ threadId: "child" }, { turnId: "old" }, { turnId: undefined }])
      expect(await server.request("item/tool/call", { ...call, callId: "bad", ...patch }).answer).toMatchObject({ result: { success: false } });
    expect(backend.goals.current).toBeNull();
    const response = server.request("item/tool/call", { ...call, callId: "start" });
    await tick();
    expect(backend.pendingApprovals()).toHaveLength(0);
    expect(await response.answer).toMatchObject({ result: { success: true } });
    expect(backend.goals.current?.jobs).toHaveLength(2);
    backend.shutdown();
  });

  it("does not report a downgrade while native continuations still use bypass", async () => {
    const server = new FakeCodexServer();
    const t = await makeProject({ runner: (th, hooks) => new CodexRunner(th, hooks, () => server, async () => []), backend: { findAgent: () => "/opt/codex" } });
    const { backend } = t;
    await backend.updateSettings({ providers: ["claude", "codex"], defaultPermissionMode: "bypassPermissions" });
    await backend.createAssistant({ provider: "codex", permissionMode: "bypassPermissions" });
    let objective: unknown;
    server.handle("thread/goal/get", () => ({ goal: null }));
    server.handle("thread/goal/set", p => {
      objective ??= p.objective;
      return { goal: { ...goal, objective, status: p.status } };
    });
    server.handle("turn/start", () => ({ turn: { id: "first" } }));
    backend.goals.start({
      projectId: t.project.id, repo: "", scope: "Check setup", issues: [], exclude: [], slots: 1, limit: 1, minutes: 5,
      general: { constraints: "Local", criteria: "Checked", tasks: [] }, native: true,
    }, undefined, null, null, { permissionMode: "bypassPermissions", publishing: "local" });
    await waitFor(() => server.last("thread/goal/set")?.status === "active", "native worker");
    const id = backend.goals.current!.jobs[0].threadId!;
    expect(server.last("turn/start")?.approvalPolicy).toBe("never");
    await expect(backend.setPermissionMode(id, "default")).rejects.toThrow("Stop the goal worker");
    expect(backend.getThread(id)?.permissionMode).toBe("bypassPermissions");
    backend.shutdown();
  });

  it("counts native continuations as one assignment and releases on completion", async () => {
    const { server, runner, records } = native();
    await tick();
    expect(server.last("thread/goal/set")).toMatchObject({ status: "active", origin: "automatic" });
    server.notify("turn/started", { threadId, turn: { id: "first" } });
    server.notify("item/started", { threadId, item: { type: "userMessage", clientId: "msg" } });
    server.notify("turn/completed", { threadId, turn: { id: "first", status: "completed" } });
    expect(records().some(e => e.kind === "turn-end")).toBe(false);
    server.notify("turn/started", { threadId, turn: { id: "second" } });
    server.notify("thread/goal/updated", { threadId, goal: { ...goal, status: "complete" } });
    server.notify("turn/completed", { threadId, turn: { id: "second", status: "completed" } });
    await tick();
    expect(records().filter(e => e.kind === "turn-end")).toMatchObject([{ ok: true, answers: ["msg"], turns: 2 }]);
    expect(server.count("turn/start")).toBe(1);
    expect(server.count("thread/goal/clear")).toBe(1);
    await runner.stop();
  });

  it("falls back once when the capability is missing", async () => {
    const { runner, server } = setup({ nativeGoal: vi.fn() });
    runner.send({ text: "one", images: [] }, "msg");
    await tick();
    expect(server.count("turn/start")).toBe(1);
    expect(server.count("thread/goal/set")).toBe(0);
    await runner.stop();
  });

  it("does not start an ordinary turn after an ambiguous mutation or stop", async () => {
    const a = native();
    a.server.handle("thread/goal/set", () => { throw new Error("refused"); });
    await tick();
    expect(a.exits[0]).toBeInstanceOf(Error);
    expect(a.server.count("turn/start")).toBe(0);
    const b = native();
    await tick();
    await b.runner.interrupt();
    expect(b.server.closed).toBe(true);
    expect(b.server.last("thread/goal/set")?.status).toBe("paused");
  });

  it("enforces the native budget and never starts a fourth turn", async () => {
    const { server, records, runner } = native();
    await tick();
    expect(server.requests.find(r => r.method === "thread/goal/set")?.params).toEqual({ ...goal, status: "paused", origin: "automatic" });
    for (const id of ["first", "next", "last"]) {
      server.notify("turn/started", { threadId, turn: { id } });
      server.notify("turn/completed", { threadId, turn: { id, status: "completed" } });
    }
    await tick();
    expect(server.count("thread/goal/clear")).toBe(1);
    expect(records().filter(e => e.kind === "turn-end")).toMatchObject([{ ok: false, turns: 3, answers: ["msg"] }]);
    server.notify("turn/started", { threadId, turn: { id: "stray" } });
    expect(server.closed).toBe(true);
    await runner.stop();
  });

  it("closes the worker on an unexpected objective or missing budget", async () => {
    for (const change of [{ objective: "different" }, { tokenBudget: null }]) {
      const { server, exits } = native();
      await tick();
      server.notify("thread/goal/updated", { threadId, goal: { ...goal, status: "active", ...change } });
      expect(server.closed).toBe(true);
      expect(exits[0]).toBeInstanceOf(Error);
    }
  });
});
