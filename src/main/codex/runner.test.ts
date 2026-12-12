import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Thread } from "@shared/types";
import type { NimisMcp } from "../mcp";
import type { AgentEvent, AgentTool, ApprovalDecision, RunnerHooks } from "../runner";
import { FakeCodexServer } from "./fakeServer";
import { CodexRunner, codexInput, readCodexTranscript } from "./runner";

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
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function tool(name: string, extras: Partial<AgentTool> = {}): AgentTool {
  return { name, description: `The ${name} tool.`, shape: { threadId: z.string() }, run: vi.fn(async (args: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: `${name} ran on ${String(args.threadId)}` }] })), ...extras };
}

function setup(options: { thread?: Partial<Thread>; approve?: (name: string, input: Record<string, unknown>, signal: AbortSignal) => Promise<ApprovalDecision> } = {}) {
  const server = new FakeCodexServer();
  const events: AgentEvent[] = [];
  const exits: (Error | null)[] = [];
  const tools = [tool("get_thread", { readOnly: true }), tool("send_message")];
  const nimis: NimisMcp = { server: () => ({ name: "nimis", instructions: "Use nimis's tools.", tools }), call: async () => ({ content: [] }) };
  const approvals: { name: string; input: Record<string, unknown>; toolUseId: string; signal: AbortSignal }[] = [];
  const hooks: RunnerHooks = {
    onEvent: (e) => events.push(e),
    onExit: (e) => exits.push(e),
    requestApproval: (name, input, toolUseId, _reason, signal) => {
      approvals.push({ name, input, toolUseId, signal });
      return options.approve ? options.approve(name, input, signal) : Promise.resolve({ allow: true, input });
    },
    nimis,
  };
  const runner = new CodexRunner({ ...thread, ...options.thread }, hooks, () => server);
  const records = () => events.flatMap((e) => (e.type === "record" ? [e.event] : []));
  return { server, runner, events, records, exits, approvals, tools };
}

describe("CodexRunner", () => {
  it("starts a Codex thread with nimis's tools and the thread's model, and records its id", async () => {
    const { server, records, runner, events } = setup();
    await tick();
    expect(server.requests.map((r) => r.method).slice(0, 2)).toEqual(["initialize", "thread/start"]);
    expect(server.notifications).toEqual(["initialized"]);
    const start = server.last("thread/start")!;
    expect(start).toMatchObject({ cwd: "/work/tree", model: "gpt-6.3-astra", approvalPolicy: "untrusted", sandbox: "workspace-write" });
    expect(start.developerInstructions).toContain("Use nimis's tools.");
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

  it("resumes a thread it ran before, without giving its tools again", async () => {
    const { server, runner } = setup({ thread: { sessionId: "earlier" } });
    await tick();
    expect(server.count("thread/start")).toBe(0);
    expect(server.last("thread/resume")).toMatchObject({ threadId: "earlier", cwd: "/work/tree" });
    expect(server.last("thread/resume")).not.toHaveProperty("dynamicTools");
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

  it("doesn't ask before nimis's tools in a mode that doesn't ask", async () => {
    const { server, runner, approvals } = setup({ thread: { permissionMode: "acceptEdits" } });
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

  it("knows nothing when the thread can't be read", async () => {
    const server = new FakeCodexServer({
      "thread/read": () => {
        throw new Error("No such thread.");
      },
    });
    expect(await readCodexTranscript("gone", "/work", () => server)).toEqual({ received: new Set(), compactedAt: null });
  });
});
