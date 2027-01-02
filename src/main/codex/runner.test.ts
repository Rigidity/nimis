import { createHash } from "node:crypto";
import { NO_PROJECT } from "@shared/types";
import { ASSISTANT_INSTRUCTIONS } from "../assistant";
import { inputInstructions } from "./questions";
import { questionGuidance } from "@shared/questionGuidance";
import { HISTORY_RULE } from "../rotation";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Thread } from "@shared/types";
import { buildItems, toolCallState } from "../../renderer/src/timelineItems";
import { FakeRunner } from "../../sandbox/fakeRunner";
import { nimisMcp, type NimisMcp } from "../mcp";
import { type AgentEvent, type AgentTool, type ApprovalDecision, ASSISTANT_DASHBOARD, ASSISTANT_ROUTING, DASHBOARD_NOTES, DESKTOP_GUIDANCE, INTERFACE_NOTES, REPORT_NOTES, type RunnerHooks, type SessionThread } from "../runner";
import { type AccountLogin, identityOf } from "../accounts";
import { FakeCodexServer } from "./fakeServer";
import { codexInput } from "./events";
import { CodexRunner, forkCodexSession, NAMESPACE_DESCRIPTION_LIMIT, codexPolicy, dynamicTools, gitDirs, readCodexTranscript } from "./runner";
import type { TransportFactory } from "./rpc";
import { homedir } from "node:os";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { makeBackend, makeProject, makeRepo, sh, tempDir, waitFor } from "../../test/helpers";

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
  permissionMode: "auto",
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
  autoSettle: null,
  hideFromComputers: null,
  assistant: false,
  headline: null,
};

/** Every supported session has exactly one Plan profile available for later turns. */
function checkConfig(params: Record<string, unknown>, hidden: Record<string, string> = {}) {
  const config = params.config as Record<string, unknown>;
  const name = Object.keys(config).find(k => k.startsWith("permissions."))!;
  expect(name).toMatch(/^permissions\.nimis_plan_[a-f0-9]+$/);
  const auth = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json");
  expect(config).toEqual({
    "features.default_mode_request_user_input": true,
    [name]: { filesystem: { ":root": "read", [auth]: "deny", ...hidden }, network: { enabled: true } },
    sandbox_mode: "read-only",
  });
  return name.slice("permissions.".length);
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function tool(name: string, extras: Partial<AgentTool> = {}): AgentTool {
  return { name, description: `The ${name} tool.`, shape: { threadId: z.string() }, run: vi.fn(async (args: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: `${name} ran on ${String(args.threadId)}` }] })), ...extras };
}

function setup(
  options: {
    thread?: Partial<SessionThread>;
    initialize?: () => unknown;
    nimis?: NimisMcp;
    approve?: (name: string, input: Record<string, unknown>, signal: AbortSignal) => Promise<ApprovalDecision>;
    gitDirs?: (cwd: string) => Promise<string[]>;
    instructions?: RunnerHooks["sessionInstructions"];
    sessionTools?: RunnerHooks["sessionTools"];
    elicit?: RunnerHooks["elicit"];
    freshSession?: boolean;
    note?: RunnerHooks["note"];
    env?: RunnerHooks["env"];
    account?: RunnerHooks["account"];
  } = {},
) {
  const server = new FakeCodexServer(options.initialize ? { initialize: options.initialize } : {});
  const events: AgentEvent[] = [];
  const exits: (Error | null)[] = [];
  const tools = [tool("get_thread", { readOnly: true }), tool("send_message")];
  const nimis: NimisMcp = { server: () => ({ name: "nimis", instructions: "Use nimis's tools.", tools }), call: async () => ({ content: [] }) };
  const approvals: { name: string; input: Record<string, unknown>; toolUseId: string; signal: AbortSignal; agentId?: string; userOnly?: import("../runner").UserOnly; safety?: import("../runner").SafetyCheck | null }[] = [];
  const hooks: RunnerHooks = {
    elicit: options.elicit,
    freshSession: options.freshSession,
    note: options.note,
    onEvent: (e) => events.push(e),
    onExit: (e) => exits.push(e),
    requestApproval: (name, input, toolUseId, _reason, signal, _agentId, _safetyCheck, userOnly) => {
      approvals.push({ name, input, toolUseId, signal, agentId: _agentId, safety: _safetyCheck, userOnly });
      return options.approve ? options.approve(name, input, signal) : Promise.resolve({ allow: true, input });
    },
    nimis: options.nimis ?? nimis,
    sessionInstructions: options.instructions,
    sessionTools: options.sessionTools,
    env: options.env,
    account: options.account,
    accountsRoot: options.account && "/accounts",
  };
  const launches: Parameters<TransportFactory>[] = [];
  // No git to ask by default, so a test's ticks don't race a git process.
  const runner = new CodexRunner({ ...thread, ...options.thread }, hooks, (...args) => (launches.push(args), server), options.gitDirs ?? (async () => []));
  const records = () => events.flatMap((e) => (e.type === "record" ? [e.event] : []));
  return { server, runner, events, records, exits, approvals, tools, launches };
}

it("starts the app server with what the session's environment should add", () => {
  const env = { CARGO_BUILD_JOBS: "3" };
  expect(setup({ env }).launches).toEqual([[thread.cwd, undefined, undefined, env]]);
});

describe("on an added account", () => {
  const home = "/accounts/codex-work";
  const account: AccountLogin = { key: "codex:work", provider: "codex", label: "Work", home, identity: identityOf("user-1", "space-1") };
  const start = (userId: string, over: Partial<SessionThread> = {}) => {
    const t = setup({ account, env: { CODEX_HOME: "/elsewhere", CARGO_BUILD_JOBS: "3" }, thread: over, initialize: () => ({ userAgent: "nimis/0.180.0 (fake)", codexHome: home }) });
    t.server.handle("config/read", () => ({ config: { cli_auth_credentials_store: "file" } }));
    t.server.handle("account/read", () => ({ account: { type: "chatgpt", email: "me@example.com" }, requiresOpenaiAuth: true, userId, workspaceRouting: { chatgptAccountId: "space-1" } }));
    t.runner.send({ text: "go", images: [] }, "m");
    return t;
  };

  it("runs in its folder once it's signed in as that account, with every sign-in hidden in Plan mode", async () => {
    const { server, launches, exits } = start("user-1", { permissionMode: "plan" });
    await vi.waitFor(() => expect(server.count("turn/start")).toBe(1));
    expect(launches[0][3]).toMatchObject({ CODEX_HOME: home, CARGO_BUILD_JOBS: "3", OPENAI_BASE_URL: undefined });
    const methods = server.requests.map((r) => r.method);
    expect(methods.indexOf("account/read")).toBeLessThan(methods.indexOf("thread/start"));
    // With what the project's own settings change.
    expect(server.last("config/read")).toMatchObject({ cwd: thread.cwd });
    checkConfig(server.last("thread/start")!, { "/accounts": "deny", [home]: "read", [`${home}/auth.json`]: "deny" });
    expect(exits).toEqual([]);
  });

  it.each([null, "earlier"])("starts nothing as someone else (session %s)", async (sessionId) => {
    const { server, exits } = start("user-2", { sessionId });
    await vi.waitFor(() => expect(exits).toEqual([expect.objectContaining({ message: expect.stringMatching(/\(Work\): Someone else is signed in now/) })]));
    for (const method of ["thread/start", "thread/resume", "turn/start"]) expect(server.count(method)).toBe(0);
  });

  it("copies and reads its sessions in its folder, copying only as that account", async () => {
    const at = { sessionId: "parent", codexTurnId: "selected" };
    const run = async (userId: string) => {
      const server = new FakeCodexServer({
        initialize: () => ({ userAgent: "nimis/0.180.0 (fake)", codexHome: home }),
        "config/read": () => ({ config: { cli_auth_credentials_store: "file" } }),
        "account/read": () => ({ account: { type: "chatgpt", email: "me@example.com" }, requiresOpenaiAuth: true, userId, workspaceRouting: { chatgptAccountId: "space-1" } }),
        "thread/fork": (p) => ({ thread: { id: "child", forkedFromId: "parent", turns: [{ id: "selected", status: "completed" }] }, cwd: p.cwd }),
        "thread/turns/list": () => ({ data: [] }),
      });
      const transport = vi.fn<TransportFactory>(() => server);
      return { server, transport, copy: await forkCodexSession("/work/tree", at, transport, undefined, account).catch((err: Error) => err.message) };
    };
    const mine = await run("user-1");
    expect(mine.copy).toBe("child");
    expect(mine.transport.mock.calls[0][3]).toMatchObject({ CODEX_HOME: home });
    const other = await run("user-2");
    expect(other.copy).toMatch(/Someone else/);
    expect(other.server.count("thread/fork")).toBe(0);
    mine.transport.mockClear();
    await readCodexTranscript("s", "/work/tree", mine.transport, undefined, home);
    expect(mine.transport.mock.calls[0][3]).toMatchObject({ CODEX_HOME: home });
  });
});

describe("provider MCP elicitation", () => {
  const method = "mcpServer/elicitation/request";
  const request = {
    threadId: "codex-thread", turnId: "live", serverName: "example", environmentId: "local",
    mode: "form", message: "Server-only question", _meta: { ignored: "hidden-meta" },
    requestedSchema: { type: "object", properties: { location: { type: "string" }, count: { type: "integer" } }, required: ["location"] },
  };
  const yes = { action: "accept" as const, values: { location: "desktop-only", count: "2" } };
  const cancel = { action: "cancel", content: null, _meta: null };

  it.each([null, "parent"])("only sends explicit live replies to the requesting server for parent %s", async parentId => {
    const elicit = vi.fn<NonNullable<RunnerHooks["elicit"]>>(async () => yes);
    const { server, runner, events, approvals } = setup({ thread: { parentId, permissionMode: "bypassPermissions" }, elicit });
    runner.send({ text: "go", images: [] }, "m");
    await tick();
    server.notify("turn/started", { threadId: request.threadId, turn: { id: request.turnId } });
    expect(elicit).not.toHaveBeenCalled();
    for (const change of [{ threadId: "other" }, { turnId: "old" }, { turnId: null }]) {
      expect((await server.request(method, { ...request, ...change }).answer).result).toEqual(cancel);
    }
    expect(elicit).not.toHaveBeenCalled();
    expect((await server.request(method, request).answer).result).toEqual({
      action: "accept", content: { location: "desktop-only", count: 2 }, _meta: null,
    });
    expect(elicit.mock.calls[0][0]).toMatchObject({ server: "example", environment: "local", message: request.message });
    expect(JSON.stringify(elicit.mock.calls)).not.toContain("hidden-meta");
    elicit.mockResolvedValueOnce({ action: "accept", values: {} });
    const confirmation = { ...request, requestedSchema: { type: "object", properties: {} } };
    expect((await server.request(method, confirmation).answer).result).toEqual({ action: "accept", content: {}, _meta: null });
    for (const action of ["decline", "cancel"] as const) {
      elicit.mockResolvedValueOnce({ action });
      expect((await server.request(method, request).answer).result).toEqual({ ...cancel, action });
    }
    expect((await server.request(method, { ...request, mode: "url", url: "https://example.invalid/hidden-meta" }).answer).result).toEqual(cancel);
    expect(elicit.mock.calls.at(-1)?.[0].unsupported).toContain("External");
    expect((await server.request(method, { ...request, message: "Enter a backup code" }).answer).result).toEqual(cancel);
    expect(elicit.mock.calls.at(-1)?.[0].fields).toEqual([]);
    elicit.mockResolvedValueOnce({ action: "accept", values: { location: "x".repeat(32) } });
    expect((await server.request(method, request).answer).result).toEqual(cancel);
    expect(JSON.stringify(elicit.mock.calls)).not.toContain("hidden-meta");
    expect(approvals).toEqual([]);
    expect(JSON.stringify(events)).not.toMatch(/desktop-only|Server-only|hidden-meta/);
    await runner.stop();
  });

  it.each(["resolved", "interrupt", "completed", "timeout", "next"])("cancels and drops late answers on %s", async reason => {
    let reply!: (value: typeof yes) => void;
    const elicit = vi.fn<NonNullable<RunnerHooks["elicit"]>>(() => new Promise(resolve => { reply = resolve; }));
    const { runner, server, events } = setup({ elicit });
    runner.send({ text: "go", images: [] }, "m");
    await tick();
    const threadId = request.threadId;
    server.notify("turn/started", { threadId, turn: { id: request.turnId } });
    try {
      if (reason === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const q = server.request(method, request);
      await Promise.resolve();
      if (reason === "resolved") server.notify("serverRequest/resolved", { threadId, requestId: q.id });
      if (reason === "completed") server.notify("turn/completed", { threadId, turn: { id: request.turnId, status: "completed" } });
      if (reason === "next") server.notify("turn/started", { threadId, turn: { id: "another" } });
      if (reason === "interrupt") await runner.interrupt();
      if (reason === "timeout") await vi.advanceTimersByTimeAsync(300_001);
      expect((await q.answer).result).toEqual(cancel);
      expect(elicit.mock.calls[0][1].aborted).toBe(true);
      reply(yes);
      await Promise.resolve();
      expect(JSON.stringify(events)).not.toContain("desktop-only");
    } finally {
      vi.useRealTimers();
      await runner.stop();
    }
  });
});

describe("Codex forks", () => {
  const forkedFrom = { threadId: "source", seq: 4, sessionId: "parent", messageUuid: "msg", codexTurnId: "selected", cwds: ["/old"], commit: "abcdef1234" };
  const turn = { id: "selected", status: "completed" };
  const child = { id: "child", forkedFromId: "parent", turns: [turn] };
  it("starts only in the verified child with the fork instructions and permissions, then resumes it", async () => {
    const options = { forkedFrom, permissionMode: "plan" as const };
    const t = setup({ thread: options, instructions: { given: null, record: vi.fn() } });
    t.server.handle("thread/fork", p => ({ thread: child, cwd: thread.cwd, activePermissionProfile: { id: p.permissions }, sandbox: { type: "readOnly", networkAccess: true } }));
    t.runner.send({ text: "continue", images: [] }, "u");
    await tick();
    expect(t.server.last("thread/fork")).toMatchObject({
      threadId: "parent", lastTurnId: "selected", model: thread.model, cwd: thread.cwd,
      approvalPolicy: "on-request", permissions: expect.stringMatching(/^nimis_plan_/), developerInstructions: expect.stringContaining(`Read, run and edit files in your worktree ${thread.cwd}`),
    });
    expect(t.server.last("turn/start")).toMatchObject({
      threadId: "child", cwd: thread.cwd, permissions: t.server.last("thread/fork")!.permissions,
      input: [{ text: expect.stringContaining("/old") }, { text: "continue" }],
    });
    expect(t.records()[0]).toMatchObject({ kind: "session", sessionId: "child" });
    await t.runner.stop();
    const resumed = setup({ thread: { ...options, sessionId: "child" } });
    await tick();
    expect(resumed.server.last("thread/resume")).toMatchObject({ threadId: "child", permissions: expect.stringMatching(/^nimis_plan_/) });
    expect(resumed.server.last("thread/resume")!.permissions).not.toBe(t.server.last("thread/fork")!.permissions);
    expect(resumed.server.count("thread/fork")).toBe(0);
    await resumed.runner.stop();
  });

  it("copies a session up to a turn for a rollback, and only trusts a copy that ends there", async () => {
    const at = { sessionId: "parent", codexTurnId: "selected" };
    let server = new FakeCodexServer({ "thread/fork": (p) => ({ thread: child, cwd: p.cwd }) });
    expect(await forkCodexSession("/work/tree", at, () => server)).toBe("child");
    expect(server.last("thread/fork")).toEqual({ threadId: "parent", lastTurnId: "selected", cwd: "/work/tree" });
    expect(server.count("turn/start") + server.count("thread/resume")).toBe(0);
    expect(server.closed).toBe(true);
    for (const bad of [{ thread: { ...child, id: "parent" } }, { thread: { ...child, turns: [turn, { id: "later", status: "completed" }] } }, { thread: { ...child, turns: [{ ...turn, status: "interrupted" }] } }, { thread: child, cwd: "/elsewhere" }]) {
      server = new FakeCodexServer({ "thread/fork": (p) => ({ cwd: p.cwd, ...bad }) });
      await expect(forkCodexSession("/work/tree", at, () => server)).rejects.toThrow(/did not confirm/);
      expect(server.closed).toBe(true);
    }
    server = new FakeCodexServer({ "thread/fork": () => new Promise(() => {}) });
    await expect(forkCodexSession("/work/tree", at, () => server, 20)).rejects.toThrow(/took too long/);
    await expect(forkCodexSession("/work/tree", { sessionId: "parent" }, () => server)).rejects.toThrow(/no recorded Codex turn/);
  });

  it.each(["none", "live", "restart"])("without its source thread, refreshes only after the child accepts its first turn (retry=%s)", async retry => {
    let fork = new FakeCodexServer({ "thread/fork": p => ({ thread: child, cwd: p.cwd }) });
    const fresh = new FakeCodexServer();
    let refresh = false;
    const t = await makeProject({
      backend: { findAgent: () => "/opt/codex" },
      runner: (th, hooks) => new CodexRunner(th, hooks, () => refresh ? fresh : fork, async () => []),
    });
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    const base = { ...thread, projectId: t.project.id, cwd: t.repo, workspace: "local" as const, branch: null, worktreePath: null };
    t.store.insertThread({ ...base, id: "source", sessionId: "parent" });
    t.store.appendEvent("source", { kind: "user", text: "private parent message", fromUser: true });
    const { id } = t.store.insertThread({ ...base, forkedFrom });
    // Nimis can't quote the source's conversation once the thread is gone.
    t.store.deleteThread("source");
    if (retry !== "none") {
      fork.handle("turn/start", () => { throw new Error("invalid model"); });
      t.backend.sendUserMessage(id, "first attempt");
      await waitFor(() => t.statusOf(id) === "error", "rejected child turn");
      if (retry === "restart") {
        await fork.close();
        fork = new FakeCodexServer();
      } else fork.handle("turn/start", () => ({ turn: { id: "retry" } }));
    }
    const prior = fork.count("turn/start");
    t.backend.sendUserMessage(id, "child restriction");
    await waitFor(() => t.statusOf(id) === "error" || fork.count("turn/start") > prior, "child turn");
    if (retry === "restart") expect(fork.last("thread/resume")?.threadId).toBe("child");
    expect(fork.count("thread/start")).toBe(0);
    expect(fork.last("turn/start")?.threadId).toBe("child");
    const { threadId, clientUserMessageId } = fork.last("turn/start")!;
    fork.notify("item/started", { threadId, item: { type: "userMessage", id: "u", clientId: clientUserMessageId } });
    fork.notify("turn/completed", { threadId, turn: { id: "c", status: "completed" } });
    await waitFor(() => t.statusOf(id) === "idle", "fork idle");
    expect(t.store.codexTools(id)).toBeNull();
    refresh = true;
    t.backend.sendUserMessage(id, "independent follow-up");
    await waitFor(() => !!fresh.last("turn/start") || fork.count("turn/start") > prior + 1, "follow-up");
    expect(fork.count("turn/start")).toBe(prior + 1);
    expect(fork.closed).toBe(true);
    expect(fresh.last("thread/start")).toMatchObject({ dynamicTools: expect.any(Array), developerInstructions: expect.stringContaining("/old") });
    expect(fresh.count("thread/fork")).toBe(0);
    const input = JSON.stringify(fresh.last("turn/start")!.input);
    expect(input).toContain("child restriction");
    expect(input).toContain("Thread source, forked here");
    expect(input).toContain("was deleted");
    t.backend.shutdown();
  });

  async function forkProject() {
    const state = { server: new FakeCodexServer(), extra: false, browser: false };
    const t = await makeProject({
      backend: { findAgent: () => "/opt/codex" },
      runner: (th, hooks) => {
        const nimis = hooks.nimis.server();
        if (state.extra) nimis.tools.push(tool("extra"));
        const browser = state.browser ? { name: "browser", instructions: "Browse", tools: [tool("navigate")] } : undefined;
        return new CodexRunner(th, { ...hooks, browser, nimis: { ...hooks.nimis, server: () => nimis } }, () => state.server, async () => []);
      },
    });
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    const finish = async (id: string) => {
      const { server } = state;
      const { threadId, clientUserMessageId } = server.last("turn/start")!;
      server.notify("item/started", { threadId, item: { type: "userMessage", id: "u", clientId: clientUserMessageId } });
      server.notify("turn/completed", { threadId, turn: { id: "x", status: "completed" } });
      await waitFor(() => t.statusOf(id) === "idle", "turn finished");
    };
    /** Sends a message and finishes its turn. Returns what the server was sent. */
    const turn = async (id: string, text: string) => {
      const { server } = state;
      const prior = server.count("turn/start");
      t.backend.sendUserMessage(id, text);
      await waitFor(() => t.statusOf(id) === "error" || server.count("turn/start") > prior, "turn started");
      await finish(id);
      return JSON.stringify(server.last("turn/start")!.input);
    };
    const source = (await t.backend.createThread({ projectId: t.project.id, prompt: "source request", workspace: "local", provider: "codex" })).id;
    await waitFor(() => !!state.server.last("turn/start"), "source started");
    await finish(source);
    const { seq } = t.store.appendEvent(source, { kind: "reply", blocks: [{ type: "text", text: "source answer" }] });
    t.store.appendEvent(source, { kind: "user", text: "after the fork point", fromUser: true });
    const fork = (from = source, at = seq) => t.store.insertThread({ ...thread, projectId: t.project.id, cwd: t.repo, workspace: "local", branch: null, worktreePath: null,
      id: crypto.randomUUID(), forkedFrom: { ...forkedFrom, threadId: from, seq: at, sessionId: t.thread(from)!.sessionId! } }).id;
    const restart = async (handlers = {}) => {
      await state.server.close();
      state.server = new FakeCodexServer(handlers);
    };
    return { ...t, state, turn, source, fork, restart };
  }

  it("keeps the whole source session across turns when its tools are current", async () => {
    const t = await forkProject();
    const id = t.fork();
    await t.restart({ "thread/fork": (p: Record<string, unknown>) => ({ thread: { ...child, forkedFromId: p.threadId }, cwd: p.cwd }) });
    await t.turn(id, "first");
    await t.turn(id, "second");
    expect(t.state.server.last("thread/fork")?.threadId).toBe("codex-thread");
    expect(t.state.server.count("thread/fork")).toBe(1);
    expect(t.state.server.count("thread/start")).toBe(0);
    await t.restart();
    await t.turn(id, "third");
    expect(t.state.server.last("thread/resume")?.threadId).toBe("child");
    expect(t.state.server.count("thread/start")).toBe(0);
    t.backend.shutdown();
  });

  it.each(["changed", "unknown", "replaced"])("gives a fork of a session with %s tools its own current ones from the first turn", async why => {
    const t = await forkProject();
    // A session from before Nimis recorded tools.
    if (why === "unknown") t.store.updateThread(t.source, { sessionId: "legacy" });
    const id = t.fork();
    if (why === "changed") t.state.extra = true;
    // The source has started another session since.
    if (why === "replaced") t.store.startCodexSession(t.source, "codex-thread", "later", t.store.codexTools(t.source)!.fingerprint);
    await t.restart({ "thread/start": () => ({ thread: { id: "fresh" } }) });
    const input = await t.turn(id, "first");
    const { server } = t.state;
    expect(server.count("thread/fork")).toBe(0);
    const catalog = server.last("thread/start")!.dynamicTools as { name: string; tools: { name: string }[] }[];
    expect(catalog[0].tools.some(x => x.name === "extra")).toBe(why === "changed");
    expect(server.last("thread/start")!.developerInstructions).toContain("/old");
    expect(input).toContain("source request");
    expect(input).toContain("source answer");
    expect(input).not.toContain("after the fork point");
    expect(await t.turn(id, "second")).not.toContain("source request");
    expect(server.count("thread/start")).toBe(1);
    t.backend.shutdown();
  });

  it("never carries over a source's tools the fork isn't given", async () => {
    const t = await forkProject();
    t.state.browser = true;
    await t.restart();
    await t.turn(t.source, "browse");
    expect(t.state.server.last("thread/start")?.dynamicTools).toContainEqual(expect.objectContaining({ name: "browser" }));
    const id = t.fork();
    t.state.browser = false;
    await t.restart({ "thread/start": () => ({ thread: { id: "fresh" } }) });
    await t.turn(id, "first");
    expect(t.state.server.count("thread/fork")).toBe(0);
    expect(JSON.stringify(t.state.server.last("thread/start")!.dynamicTools)).not.toContain("navigate");
    t.backend.shutdown();
  });

  it("forks natively when the source is deleted while the fork's session starts", async () => {
    const t = await forkProject();
    const id = t.fork();
    t.state.extra = true;
    await t.restart({
      initialize: () => { t.store.deleteThread(t.source); return {}; },
      "thread/fork": (p: Record<string, unknown>) => ({ thread: { ...child, forkedFromId: p.threadId }, cwd: p.cwd }),
    });
    await t.turn(id, "first");
    expect(t.state.server.count("thread/fork")).toBe(1);
    expect(t.state.server.count("thread/start")).toBe(0);
    t.backend.shutdown();
  });

  it("keeps the source's conversation, in order, when a later refresh replaces a fork's session", async () => {
    const t = await forkProject();
    const id = t.fork();
    await t.restart({ "thread/fork": (p: Record<string, unknown>) => ({ thread: { ...child, forkedFromId: p.threadId }, cwd: p.cwd }) });
    await t.turn(id, "fork request");
    const { seq } = t.store.appendEvent(id, { kind: "reply", blocks: [{ type: "text", text: "fork answer" }] });
    const grandchild = t.fork(id, seq);
    t.state.extra = true;
    for (const [target, session] of [[id, "refreshed"], [grandchild, "nested"]]) {
      await t.restart({ "thread/start": () => ({ thread: { id: session } }) });
      const input = await t.turn(target, "latest");
      expect(t.state.server.count("thread/start")).toBe(1);
      const order = ["source request", "source answer", "fork request", "fork answer"].map(text => input.indexOf(text));
      expect(order[0]).toBeGreaterThan(-1);
      expect(order).toEqual(order.toSorted((a, b) => a - b));
      // Says where each thread's messages end, after the source's and before the fork's own.
      const divider = input.indexOf("from thread " + t.source);
      expect(divider).toBeGreaterThan(order[1]);
      expect(divider).toBeLessThan(order[2]);
      expect(input).not.toContain("after the fork point");
    }
    t.backend.shutdown();
  });

  it("keeps a nested fork's session for its first turn when an earlier source was deleted", async () => {
    const t = await forkProject();
    const id = t.fork();
    const handlers = { "thread/fork": (p: Record<string, unknown>) => ({ thread: { ...child, id: "copy-of-" + p.threadId, forkedFromId: p.threadId }, cwd: p.cwd }) };
    await t.restart(handlers);
    await t.turn(id, "fork request");
    const { seq } = t.store.appendEvent(id, { kind: "reply", blocks: [{ type: "text", text: "fork answer" }] });
    const nested = t.fork(id, seq);
    t.store.deleteThread(t.source);
    t.state.extra = true;
    await t.restart(handlers);
    await t.turn(nested, "first");
    expect(t.state.server.last("thread/fork")?.threadId).toBe("copy-of-codex-thread");
    expect(t.state.server.count("thread/start")).toBe(0);
    t.backend.shutdown();
  });

  it.each([
    { tools: "current", source: "kept" }, { tools: "changed", source: "kept" }, { tools: "changed", source: "deleted" },
  ])("retries a rejected first turn in the session it started %j", async ({ tools, source }) => {
    const t = await forkProject();
    const id = t.fork();
    t.state.extra = tools === "changed";
    const rejected = { "turn/start": () => { throw new Error("invalid model"); } };
    await t.restart({ ...rejected, "thread/start": () => ({ thread: { id: "fresh" } }),
      "thread/fork": (p: Record<string, unknown>) => ({ thread: { ...child, forkedFromId: p.threadId }, cwd: p.cwd }) });
    t.backend.sendUserMessage(id, "rejected");
    await waitFor(() => t.statusOf(id) === "error", "rejected first turn");
    if (source === "deleted") t.store.deleteThread(t.source);
    await t.restart();
    const input = await t.turn(id, "retry");
    const { server } = t.state;
    expect(server.last("thread/resume")?.threadId).toBe(tools === "changed" ? "fresh" : "child");
    expect(server.count("thread/start") + server.count("thread/fork")).toBe(0);
    // Quoted once for a new session. A native fork already has it.
    expect(input.split("source request")).toHaveLength(tools === "changed" && source === "kept" ? 2 : 1);
    expect(input.includes("was deleted")).toBe(source === "deleted");
    expect(await t.turn(id, "next")).not.toContain("source request");
    t.backend.shutdown();
  });

  it("starts a new session for a fork that moved here from another provider", async () => {
    const t = setup({ thread: { forkedFrom: { ...forkedFrom, codexTurnId: undefined } }, freshSession: true });
    t.runner.send({ text: "continue", images: [] }, "u");
    await tick();
    expect(t.server.last("thread/start")).toBeDefined();
    expect([t.server.last("thread/fork"), t.server.last("thread/resume")]).toEqual([undefined, undefined]);
    expect(t.server.last("turn/start")?.input).toMatchObject(expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("continue") })]));
    await t.runner.stop();
  });

  it("repeats the worktree instructions if Codex rejected the first turn", async () => {
    const record = vi.fn();
    const t = setup({ thread: { forkedFrom }, instructions: { given: null, record } });
    t.server.handle("thread/fork", () => ({ thread: child, cwd: thread.cwd }));
    t.server.handle("turn/start", () => { throw new Error("invalid model"); });
    t.runner.send({ text: "continue", images: [] }, "u");
    await tick();
    expect(record).not.toHaveBeenCalled();
    t.server.handle("turn/start", () => ({ turn: { id: "retry" } }));
    t.runner.send({ text: "retry", images: [] }, "u2");
    await tick();
    expect(t.server.last("turn/start")?.input).toMatchObject([{ text: expect.stringContaining("/old") }, { text: "retry" }]);
    expect(record).toHaveBeenCalledOnce();
    await t.runner.stop();
  });

  it.each([
    undefined,
    { thread: child, cwd: "/old" },
    { thread: { ...child, id: "parent" }, cwd: thread.cwd },
    { thread: { ...child, turns: [] }, cwd: thread.cwd },
    { thread: { ...child, forkedFromId: "other" }, cwd: thread.cwd },
    { thread: { ...child, turns: [turn, { id: "later", status: "completed" }] }, cwd: thread.cwd },
    { thread: { ...child, turns: [{ ...turn, status: "interrupted" }] }, cwd: thread.cwd },
  ])("never continues on an unsupported or unverified fork %j", async response => {
    const t = setup({ thread: { forkedFrom } });
    if (response) t.server.handle("thread/fork", () => response);
    t.runner.send({ text: "continue", images: [] }, "u");
    await tick();
    expect(t.exits[0]?.message).toMatch(/Codex/);
    expect(t.records()).toEqual([]);
    expect(t.server.requests.map(r => r.method)).toEqual(["initialize", "thread/fork"]);
    expect(t.server.closed).toBe(true);
  });
});

describe("CodexRunner", () => {
  it.each([false, true])("hands off changed and legacy catalogs once (assistant=%s)", async (assistant) => {
    let server = new FakeCodexServer();
    let version = 0;
    const t = await makeProject({
      backend: { findAgent: () => "/opt/codex" },
      runner: (th, hooks) => {
        const original = hooks.nimis.server();
        if (version === 1) original.tools.push(tool("extra"));
        if (version >= 2) original.tools.push(tool("extra", { shape: { changed: z.number() }, ...(version === 3 && { description: "Revised" }) }));
        return new CodexRunner(th, { ...hooks, nimis: { ...hooks.nimis, server: () => original } }, () => server, async () => []);
      },
    });
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    const { id } = assistant
      ? await t.backend.createAssistant({ provider: "codex" })
      : await t.backend.createThread({ projectId: t.project.id, prompt: "first", workspace: "local", provider: "codex" });
    if (assistant) t.backend.sendUserMessage(id, "first");
    const finish = async () => {
      await waitFor(() => !!server.last("turn/start"), "started");
      const { threadId, clientUserMessageId } = server.last("turn/start")!;
      server.notify("item/started", { threadId, item: { type: "userMessage", id: "u", clientId: clientUserMessageId, content: [] } });
      server.notify("turn/completed", { threadId: server.last("turn/start")!.threadId, turn: { id: "x", status: "completed" } });
      await waitFor(() => t.statusOf(id) === "idle", "idle");
      await server.close();
    };
    await finish();
    server = new FakeCodexServer();
    version = 1;
    t.backend.sendUserMessage(id, "/compact");
    await waitFor(() => !!server.last("thread/compact/start"), "compact");
    expect(server.count("thread/resume")).toBe(1);
    if (assistant) server.notify("thread/compacted", { threadId: "codex-thread" });
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "c", status: assistant ? "completed" : "failed" } });
    const compactServer = server;
    let expectedId = "codex-thread";
    for (const [index, change] of ["add", "schema", "description", "same", "remove", "legacy", "prompt", "same"].entries()) {
      if (change === "add") version = 1;
      if (change === "schema") version = 2;
      if (change === "description") version = 3;
      if (change === "remove") version = 0;
      if (change === "prompt") t.store.setSessionInstructions(id, "old");
      if (change === "legacy") t.store.updateThread(id, { sessionId: "unknown" });
      server = new FakeCodexServer({ "thread/start": () => ({ thread: { id: "new-" + index } }) });
      t.backend.sendUserMessage(id, "next-" + index);
      await finish();
      const refreshed = change !== "same" && change !== "prompt";
      expect(compactServer.closed).toBe(true);
      expect(compactServer.count("thread/backgroundTerminals/list")).toBe(0);
      if (refreshed) expectedId = "new-" + index;
      else expect(server.last("thread/resume")?.threadId).toBe(expectedId);
      expect(server.last("turn/start")?.threadId).toBe(expectedId);
      expect(server.count("thread/start")).toBe(Number(refreshed));
      expect(server.count("thread/resume")).toBe(Number(!refreshed));
      expect(server.count("turn/start")).toBe(1);
      const inputs = server.last("turn/start")!.input as { text: string }[];
      expect(inputs.at(-1)?.text).toMatch(new RegExp("next-" + index + "$"));
      expect(JSON.stringify(inputs.slice(0, -1))).not.toContain("next-" + index);
      if (refreshed) {
        const catalog = server.last("thread/start")!.dynamicTools as { tools: { name: string; inputSchema: unknown }[] }[];
        expect(catalog).toContainEqual(expect.objectContaining({ name: "nimis_input", tools: [expect.objectContaining({ name: "ask" })] }));
        expect(t.store.codexTools(id)?.fingerprint).toBe(createHash("sha256").update(JSON.stringify(catalog)).digest("hex"));
        const extra = catalog[0].tools.find(t => t.name === "extra");
        if (version) expect(extra?.inputSchema).toMatchObject({ required: [version === 1 ? "threadId" : "changed"] });
        else expect(extra).toBeUndefined();
        if (version === 3) expect(extra).toMatchObject({ description: "Revised" });
        expect(inputs[0].text).toContain("first");
        // Earlier requests continue as assignments, framed as in other handoffs.
        expect(inputs[0].text).toMatch(new RegExp(`\\[${assistant ? "user" : "message"} · [^\\]]+\\]\\n> first\\n`));
        expect(inputs[0].text).toContain(HISTORY_RULE);
      } else if (change === "prompt") expect(inputs[0].text).toContain("instructions Nimis gives you have changed");
      // Nothing but when the message was sent goes ahead of it.
      else expect(inputs.slice(0, -1).map(i => i.text)).toEqual([expect.stringMatching(/^From Nimis: Sent .+\.$/)]);
      expect(t.store.codexTools(id)?.end).toBeUndefined();
    }
    expect(t.backend.getEvents(id).filter(({ event }) => event.kind === "session" && event.toolsRefreshed)).toHaveLength(5);
    t.backend.shutdown();
  });

  it.each([
    { approval: false, server: false },
    { approval: true, server: false },
    { approval: false, server: true },
  ])("recovers on the original session before refreshing for queued input %j", async ({ approval, server }) => {
    const first = await makeProject();
    await first.backend.updateSettings({ providers: ["claude", "codex"] });
    const { id } = await first.backend.createThread({ projectId: first.project.id, prompt: "tool", workspace: "local", provider: "codex" });
    await waitFor(() => first.backend.pendingApprovals().length === 1, "interrupted approval");
    const previous = first.thread(id)!.sessionId;
    const received = new Set(first.backend.getEvents(id).flatMap(({ event }) => event.kind === "user" && event.uuid ? [event.uuid] : []));
    first.backend.shutdown();
    await tick();
    const servers: FakeCodexServer[] = [];
    const t = await makeBackend(first.dir, {
      backend: { findAgent: () => "/opt/codex", readTranscript: async () => ({ received, compactedAt: null }) },
      runner: (th, hooks) => {
        const server = new FakeCodexServer();
        servers.push(server);
        return new CodexRunner(th, hooks, () => server, async () => []);
      },
    });
    await t.backend.resumeInterrupted();
    const recovery = servers[0];
    await waitFor(() => !!recovery.last("turn/start"), "resume");
    expect(recovery.last("thread/resume")?.threadId).toBe(previous);
    expect(recovery.count("thread/start")).toBe(0);
    const input = recovery.last("turn/start")!;
    expect(received.has(String(input.clientUserMessageId))).toBe(false);
    t.backend.sendUserMessage(id, "queued follow-up");
    expect(t.queued(id)).toEqual(["queued follow-up"]);
    recovery.notify("item/started", { threadId: previous, item: { type: "userMessage", id: "u", clientId: input.clientUserMessageId, content: [] } });
    if (approval) {
      recovery.request("item/commandExecution/requestApproval", { threadId: previous, itemId: "cmd", command: "ls" });
      await waitFor(() => t.backend.pendingApprovals().length === 1, "approval pending");
    }
    if (server) {
      recovery.handle("thread/backgroundTerminals/list", () => ({ data: [{
        itemId: "dev", processId: "12", command: "npm run dev", cwd: t.thread(id)!.cwd,
        osPid: null, cpuPercent: null, rssKb: null,
      }], nextCursor: null }));
    }
    recovery.notify("turn/completed", { threadId: previous, turn: { id: "x", status: "completed" } });
    await tick();
    expect(t.backend.pendingApprovals()).toHaveLength(0);
    if (server) {
      expect(recovery.count("turn/start")).toBe(2);
      expect(recovery.closed).toBe(false);
      expect(servers).toHaveLength(1);
      const followUp = recovery.last("turn/start")!;
      recovery.notify("item/started", { threadId: previous, item: { type: "userMessage", id: "u2", clientId: followUp.clientUserMessageId } });
      recovery.notify("turn/completed", { threadId: previous, turn: { id: "y", status: "completed" } });
      await waitFor(() => t.statusOf(id) === "idle", "follow-up finished");
      expect(t.backend.liveTasks()[id].otherTasks).toBe(0);
      recovery.handle("thread/backgroundTerminals/terminate", () => ({ terminated: true }));
      await t.backend.stopTask(id, t.backend.liveTasks()[id].taskIds[0]);
      t.backend.sendUserMessage(id, "refresh now");
      await waitFor(() => !!servers[1]?.last("turn/start"), "refresh after stop");
      expect(recovery.closed).toBe(true);
    } else expect(recovery.count("turn/start")).toBe(1);
    expect(servers[1]?.count("thread/start")).toBe(1);
    expect(servers[1]?.count("turn/start")).toBe(1);
    expect(servers[1]?.last("turn/start")?.input).toContainEqual(expect.objectContaining({ text: server ? "refresh now" : "queued follow-up" }));
    t.backend.shutdown();
  });

  it("refreshes before sending again a message the old session never received", async () => {
    const first = await makeProject();
    await first.backend.updateSettings({ providers: ["claude", "codex"] });
    const { id } = await first.backend.createThread({ projectId: first.project.id, prompt: "earlier", workspace: "local", provider: "codex" });
    await waitFor(() => first.statusOf(id) === "idle", "first turn");
    const received = new Set(first.backend.getEvents(id).flatMap(({ event }) => event.kind === "user" && event.uuid ? [event.uuid] : []));
    first.store.appendEvent(id, { kind: "user", uuid: "unsent", text: "never delivered", fromUser: true });
    first.store.updateThread(id, { status: "running" });
    first.backend.shutdown();
    await tick();
    const server = new FakeCodexServer({ "thread/start": () => ({ thread: { id: "fresh" } }) });
    const t = await makeBackend(first.dir, {
      backend: { findAgent: () => "/opt/codex", readTranscript: async () => ({ received, compactedAt: null, codex: {} }) },
      runner: (th, hooks) => new CodexRunner(th, hooks, () => server, async () => []),
    });
    await t.backend.resumeInterrupted();
    await waitFor(() => !!server.last("turn/start"), "sent again");
    expect(server.count("thread/resume")).toBe(0);
    expect(server.last("thread/start")?.dynamicTools).toEqual(expect.any(Array));
    expect(server.count("turn/start")).toBe(1);
    expect(server.last("turn/start")).toMatchObject({ threadId: "fresh", clientUserMessageId: "unsent" });
    const inputs = server.last("turn/start")!.input as { text: string }[];
    expect(inputs[0].text).toContain("earlier");
    expect(inputs[0].text).not.toContain("never delivered");
    expect(inputs.at(-1)?.text).toContain("never delivered");
    t.backend.shutdown();
  });

  it("keeps the old session on failed refresh and retries only history after failed delivery", async () => {
    let server = new FakeCodexServer();
    let changed = false;
    const t = await makeProject({
      backend: { findAgent: () => "/opt/codex" },
      runner: (th, hooks) => {
        if (changed) hooks.browser = { name: "browser", instructions: "Browse", tools: [tool("navigate")] };
        return new CodexRunner(th, hooks, () => server, async () => []);
      },
    });
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "earlier", workspace: "local", provider: "codex", fromUser: true });
    await waitFor(() => !!server.last("turn/start"), "initial turn");
    await server.close();
    t.store.updateThread(id, { sessionId: "legacy" });
    t.store.appendEvent(id, { kind: "user", delegatedBy: "coordinator", text: "original assignment" });
    t.store.appendEvent(id, { kind: "user", fromUser: true, text: "withdrawal" });
    for (let i = 0; i < 17; i++) t.store.appendEvent(id, { kind: "reply", blocks: [{ type: "text", text: "progress" }] });
    t.store.appendEvent(id, { kind: "user", text: "recent", attachments: [{ kind: "file", name: "private-marker", path: "/private-marker", size: 1 }] });
    t.store.appendEvent(id, { kind: "tool-results", results: [], texts: ["private-marker"] });
    t.store.appendEvent(id, { kind: "reply", agent: "child", blocks: [{ type: "text", text: "private-marker" }] });
    server = new FakeCodexServer({ "thread/start": () => { throw new Error("unavailable"); } });
    t.backend.sendUserMessage(id, "first attempt");
    await waitFor(() => t.statusOf(id) === "error", "start failed");
    expect(t.thread(id)?.sessionId).toBe("legacy");
    expect(server.closed).toBe(true);
    expect(server.count("turn/start")).toBe(0);
    server = new FakeCodexServer({ "turn/start": () => { throw new Error("failed delivery"); } });
    t.backend.sendUserMessage(id, "second attempt");
    await waitFor(() => t.statusOf(id) === "error", "delivery failed");
    expect(t.store.codexTools(id)?.end).toBeDefined();
    await server.close();
    changed = true;
    server = new FakeCodexServer();
    t.backend.sendUserMessage(id, "third attempt");
    await waitFor(() => !!server.last("turn/start"), "retry");
    expect(server.count("thread/resume")).toBe(1);
    const input = JSON.stringify(server.last("turn/start")!.input);
    expect(input).toContain("earlier");
    expect(input).toContain("[delegated by coordinator · ");
    expect(input).toContain("original assignment");
    expect(input).toContain("withdrawal");
    expect(input).toContain("recent");
    expect(input).not.toContain("private-marker");
    expect(input).not.toContain("second attempt");
    expect(t.store.codexTools(id)?.end).toBeUndefined();
    const { threadId, clientUserMessageId } = server.last("turn/start")!;
    server.notify("item/started", { threadId, item: { type: "userMessage", id: "u", clientId: clientUserMessageId, content: [] } });
    server.notify("turn/completed", { threadId, turn: { id: "x", status: "completed" } });
    const previous = server;
    server = new FakeCodexServer({ "thread/start": () => ({ thread: { id: "current" } }) });
    t.backend.sendUserMessage(id, "independent follow-up");
    await waitFor(() => !!server.last("turn/start"), "refresh after delivery");
    expect(previous.closed).toBe(true);
    expect(server.last("thread/start")?.dynamicTools).toContainEqual(expect.objectContaining({ name: "browser" }));
    t.backend.shutdown();
  });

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

  it("reads the keyed startup limits once, using the map keys when ids are missing", async () => {
    const { server, runner, events } = setup();
    const weekly = (usedPercent: number) => ({ primary: { usedPercent, windowDurationMins: 10080 } });
    server.handle("account/rateLimits/read", () => ({
      rateLimits: weekly(5),
      rateLimitsByLimitId: { spark: weekly(10), codex: weekly(91) },
    }));
    runner.send({ text: "test", images: [] }, "m1");
    await tick();
    expect(events.filter((e) => e.type === "plan-usage")).toMatchObject([{ windows: [
      { id: "seven_day:spark", utilization: 0.1 }, { id: "seven_day", utilization: 0.91 },
    ] }]);
    await runner.stop();
  });

  it("blocks new Codex work only when the main week crosses the configured stop", async () => {
    const server = new FakeCodexServer();
    const t = await makeProject({ runner: (th, hooks) => new CodexRunner(th, hooks, () => server, async () => []), backend: { findAgent: () => "/opt/codex" } });
    try {
      await t.backend.updateSettings({ providers: ["claude", "codex"], usageStopPercent: 90 });
      const start = () => t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local", provider: "codex" });
      await start();
      await waitFor(() => server.count("turn/start") === 1, "first turn");
      const notify = (limitId: string, usedPercent: number) => server.notify("account/rateLimits/updated", {
        rateLimits: { limitId, primary: { usedPercent, windowDurationMins: 10080 } },
      });
      notify("spark", 99);
      expect(server.closed).toBe(false);
      notify("codex", 91);
      expect(t.backend.getUsage().codex?.windows).toHaveLength(2);
      await expect(start()).rejects.toThrow(/91%/);
    } finally {
      t.backend.shutdown();
    }
  });

  it.each(["codex", "other"])("records the initial %s reading only for the main limit", async (limitId) => {
    const primary = { usedPercent: 40, windowDurationMins: 10080 };
    const server = new FakeCodexServer({ "account/rateLimits/read": () => ({ rateLimits: { limitId, primary } }) });
    const t = await makeProject({ runner: (th, hooks) => new CodexRunner(th, hooks, () => server, async () => []), backend: { findAgent: () => "/opt/codex" } });
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local", provider: "codex" });
    await waitFor(() => !!t.backend.getUsage().codex, "initial reading");
    const expected = { account: "codex", source: "report", at: expect.any(Number), windowId: "seven_day", utilization: 0.4, resetsAt: null };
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
    const model = t.backend.listThreads()[0].model;
    expect(model).toMatch(/^gpt/);
    expect(t.store["db"].prepare("SELECT DISTINCT model FROM codex_requests").all()).toEqual([{ model }]);
    expect(tokens.reduce((sum, r) => sum + r.input + r.output, 0)).toBe(240);
    expect(snapshots).toEqual([{ account: "codex", source: "report", at: expect.any(Number), windowId: "five_hour", utilization: 0.3, resetsAt: null }]);
    expect(t.backend.getUsageHistory(0)).toEqual([]);
    t.backend.shutdown();
  });

  it("keeps Codex bypass on resume and on the next turn", async () => {
    const { server, runner } = setup({ thread: { sessionId: "earlier", permissionMode: "bypassPermissions" } });
    runner.send({ text: "test", images: [] }, "m1");
    await tick();
    expect(server.last("thread/resume")).toMatchObject({ approvalPolicy: "never", sandbox: "danger-full-access" });
    expect(server.last("turn/start")).toMatchObject({ approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
    await runner.stop();
  });

  it("passes the bypass policy to Codex", async () => {
    const { server, runner } = setup({ thread: { permissionMode: "bypassPermissions" } });
    await tick();
    expect(server.last("thread/start")).toMatchObject({ approvalPolicy: "never", sandbox: "danger-full-access" });
    await runner.stop();
  });

  it("tells the assistant how it works, after how to use nimis's tools", async () => {
    const { server } = setup({ thread: { assistant: true } });
    await tick();
    const instructions = server.last("thread/start")!.developerInstructions;
    expect(instructions).toBe(`Use nimis's tools.\n\n${questionGuidance("ask", true)}\n\n${INTERFACE_NOTES}\n\n${DASHBOARD_NOTES}\n\n${DESKTOP_GUIDANCE}\n\n${ASSISTANT_INSTRUCTIONS}\n\n${ASSISTANT_ROUTING}\n\n${ASSISTANT_DASHBOARD}\n\n${inputInstructions()}`);
    expect(instructions).not.toContain("**Your choice:**");
  });

  it("includes current assistant instructions in the Codex resume request", async () => {
    const { server, runner } = setup({ thread: { assistant: true, sessionId: "earlier" } });
    await tick();
    expect(server.last("thread/resume")!.developerInstructions).toContain(ASSISTANT_INSTRUCTIONS);
    await runner.stop();
  });

  it("keeps Codex's native questions for Plan mode when the thread asks on the dashboard", async () => {
    const tools: unknown[] = [];
    for (const questions of ["dashboard", "decide", "ask"] as const) {
      const { server, runner } = setup({ thread: { questionStep: questions } });
      await tick();
      const { developerInstructions, dynamicTools } = server.last("thread/start") as { developerInstructions: string; dynamicTools: unknown };
      expect(developerInstructions).toContain(questionGuidance(questions, false));
      // It comes last, so it can't tell Codex to ask natively for everything.
      expect(developerInstructions.endsWith(inputInstructions(questions))).toBe(true);
      if (questions === "ask") expect(developerInstructions).toContain("For required input call nimis_input.ask");
      else {
        expect(developerInstructions).not.toContain("For required input");
        expect(developerInstructions).toContain("use ask_user for every question, including optional ones");
      }
      tools.push(dynamicTools);
      await runner.stop();
    }
    // Other tools would make a running session start over.
    expect(tools[1]).toEqual(tools[0]);
    expect(tools[2]).toEqual(tools[0]);
  });

  it("starts a Codex thread with nimis's tools and the thread's model, and records its id", async () => {
    const { server, records, runner, events } = setup();
    await tick();
    expect(server.requests.map((r) => r.method).slice(0, 2)).toEqual(["initialize", "thread/start"]);
    expect(server.notifications).toEqual(["initialized"]);
    const start = server.last("thread/start")!;
    expect(start).toMatchObject({ cwd: "/work/tree", model: "gpt-6.3-astra", approvalPolicy: "on-request", sandbox: "workspace-write" });
    expect(start.developerInstructions).toBe(`Use nimis's tools.\n\n${questionGuidance("ask", false)}\n\n${INTERFACE_NOTES}\n\n${DASHBOARD_NOTES}\n\n${DESKTOP_GUIDANCE}\n\n${REPORT_NOTES}\n\n${inputInstructions()}`);
    expect(start.developerInstructions).not.toContain(ASSISTANT_INSTRUCTIONS);
    expect(start.developerInstructions).not.toContain("**Your choice:**");
    checkConfig(start);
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
      expect.objectContaining({ name: "nimis_input", tools: [expect.objectContaining({ name: "ask" })] }),
    ]);
    expect(records()).toEqual([{ kind: "session", sessionId: "codex-thread", model: "gpt-6-luna" }]);
    expect(events).toContainEqual({ type: "plan-usage", complete: false, codex: { readAt: expect.any(Number) }, windows: [{ id: "five_hour", utilization: 0.12, resetsAt: 100_000, status: "allowed" }] });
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
      expect(input[0]!.text).toContain("delegate every repository edit, commit and PR creation or update, however small, to a visible Nimis project thread");
      expect(input[0]!.text).toContain("For merges verify the live PR");
      expect(input[1]!.text).toBe("hi");
      expect(stale.recorded).toEqual([current]);
      await finishTurn(server);
      runner.send({ text: "again", images: [] }, "m2");
      await tick();
      expect(firstInput(server)).toBe("again");
      await runner.stop();
    });

    it("updates older sessions without asking for choice markers", async () => {
      const plain = known(null);
      const ordinary = setup({ instructions: plain, thread: { sessionId: "earlier" } });
      ordinary.runner.send({ text: "hi", images: [] }, "m1");
      await tick();
      expect(firstInput(ordinary.server)).toContain("stop dependent work");
      checkConfig(ordinary.server.last("thread/resume")!);
      expect(firstInput(ordinary.server)).not.toContain("**Your choice:**");
      expect(ordinary.server.last("turn/start")!.input).toMatchObject([{ text: expect.stringContaining(questionGuidance("ask", false)) }, { text: "hi" }]);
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
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/work/tree"], networkAccess: true },
    });
    await runner.setModel("gpt-6-sol");
    expect(server.last("turn/settings/update")).toEqual({ threadId: "codex-thread", turnId: expect.any(String), model: "gpt-6-sol" });
    await runner.setEffort("low");
    expect(server.last("turn/settings/update")).toEqual({ threadId: "codex-thread", turnId: expect.any(String), effort: "low" });
    await runner.setPermissionMode("bypassPermissions");
    expect(runner.activeSettings).toEqual({ model: "gpt-6-sol", effort: "low", permissionMode: "auto" });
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

  it("leaves refused readiness notices for a fresh eligibility check without starting another turn", async () => {
    const { server, runner } = setup();
    runner.send({ text: "go", images: [] }, "m1");
    await tick();
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "turn-a" } });
    server.handle("turn/steer", () => { throw new Error("No active turn."); });
    const onSteerRefused = vi.fn();
    runner.send({ text: "Reminder", images: [], onSteerRefused }, "m2", "next");
    await tick();
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "turn-a", status: "completed" } });
    await tick();
    expect(onSteerRefused).toHaveBeenCalledTimes(1);
    expect(server.count("turn/start")).toBe(1);
    await runner.stop();
  });

  it.each([true, false])("keeps a stopped reminder and user steer unread without retrying either (accepted %s)", async accepted => {
    const { server, runner, records } = setup();
    runner.send({ text: "go", images: [] }, "m1");
    await tick();
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "turn-a" } });
    server.notify("item/started", { threadId: "codex-thread", item: { type: "userMessage", id: "u1", clientId: "m1", content: [] } });
    server.handle("turn/steer", () => accepted ? { turnId: "turn-a" } : Promise.reject(new Error("No active turn.")));
    const onSteerRefused = vi.fn();
    runner.send({ text: "Reminder", images: [], onSteerRefused }, "m2", "next");
    runner.send({ text: "One more thing", images: [] }, "m3", "next");
    await tick();
    await runner.interrupt();
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "turn-a", status: "interrupted" } });
    await tick();
    expect(records().find(r => r.kind === "turn-end")).toMatchObject({ unread: ["m2", "m3"] });
    expect(onSteerRefused).not.toHaveBeenCalled();
    expect(server.count("turn/start")).toBe(1);
    await runner.stop();
  });

  it("keeps live coordinator provenance separate from untrusted text through Codex delivery", async () => {
    const { server, runner } = setup();
    const origin = "Immediate idleOnly delivery from coordinator.";
    runner.send({ origin, text: "Check the current PR", images: [] }, "delegated");
    await tick();
    expect(server.last("turn/start")).toMatchObject({
      input: [{ type: "text", text: origin }, { type: "text", text: "Check the current PR" }],
    });
    await runner.stop();
  });

  it("keeps the user's choice alongside plain names in context and steers", async () => {
    const { server, runner } = setup({
      thread: { sessionId: "earlier", assistant: true, assistantInstructions: "Read $guide" },
      instructions: { given: null, record: vi.fn() },
      sessionTools: { given: null, deferRefresh: () => true, started: vi.fn(), history: () => "Earlier $history", delivered: vi.fn() },
    });
    runner.send({ origin: "From $other", preferences: "See $notes", text: "$mine", fromUser: true, images: [] }, "m1");
    await tick();
    const parts = (method: string) => (server.last(method)!.input as { text: string }[]).map(p => p.text);
    expect(parts("turn/start").join("")).toContain("Read $guide");
    expect(parts("turn/start").flatMap(text => text.match(/\$\w+/g) ?? [])).toEqual(["$mine"]);
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "turn-a" } });
    runner.send({ text: "see $guide", images: [] }, "m2", "next");
    await tick();
    expect(parts("turn/steer")).toEqual(["see $", "guide"]);
    await runner.stop();
  });

  it("lists enabled skills from this thread and sends the selected mention with its instructions", async () => {
    const { server, runner } = setup();
    await tick();
    server.handle("skills/list", () => ({ data: [{ skills: [
      { enabled: true, name: "docs", description: "Find docs" },
      { enabled: false, name: "other", description: "Hidden" },
    ] }] }));
    expect(await runner.composerCommands()).toEqual([{ name: "docs", description: "Find docs", skill: true }]);
    expect(server.last("skills/list")).toEqual({ cwds: [thread.cwd] });
    runner.send({ text: "Use $docs here", fromUser: true, images: [] }, "s1");
    await tick();
    expect(server.last("turn/start")).toMatchObject({ input: expect.arrayContaining([{ type: "text", text: "Use $docs here", text_elements: [] }]) });
    await runner.stop();
  });

  it("compacts on /compact, and interrupts the running turn", async () => {
    const { server, runner, records } = setup();
    runner.send({ text: "/compact", images: [], compact: true }, "c1");
    await tick();
    expect(server.last("thread/compact/start")).toEqual({ threadId: "codex-thread" });
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "k" } });
    expect(runner.canSteer).toBe(false);
    await runner.setEffort("low");
    expect(server.count("turn/settings/update")).toBe(0);
    expect(runner.activeSettings).toBeUndefined();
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
    expect(records().at(-1)).toEqual({ kind: "turn-end", ok: false, unstarted: true, failure: "The model gpt-9 doesn't exist.", durationMs: 0, turns: 0, sessionCostUsd: null, answers: ["m1"] });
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

  it("routes bypass permission requests through the sandbox setting", async () => {
    const { server, runner, approvals } = setup({ thread: { permissionMode: "bypassPermissions" } });
    await tick();
    await server.request("item/permissions/requestApproval", { threadId: "codex-thread", itemId: "x", permissions: {} }).answer;
    expect(approvals[0]).toMatchObject({ safety: "sandbox", userOnly: false });
    await runner.stop();
  });

  it("leaves to the user only what goes beyond the sandbox: every ask but a question in Auto and Plan, and widening it", async () => {
    for (const [mode, userOnly] of [["auto", true], ["plan", true]] as const) {
      const { server, runner, approvals } = setup({ thread: { permissionMode: mode } });
      await tick();
      await server.request("item/commandExecution/requestApproval", { threadId: "codex-thread", itemId: "c1", command: "ls" }).answer;
      await server.request("item/permissions/requestApproval", { threadId: "codex-thread", itemId: "x", permissions: {} }).answer;
      // A blocking question is a watcher's to answer in every mode.
      await server.request("item/tool/requestUserInput", { threadId: "codex-thread", itemId: "q", isBlocking: true, questions: [{ id: "reason", question: "Why?", options: null }] }).answer;
      expect(approvals.map((a) => [a.name, a.userOnly])).toEqual([["Bash", userOnly], ["RequestPermissions", true], ["AskUserQuestion", false]]);
      await runner.stop();
    }
  });

  it("leaves a running Plan turn's asks to the user, though the next turn is in Bypass", async () => {
    const { server, runner, approvals } = setup({ thread: { permissionMode: "plan" } });
    runner.send({ text: "work", images: [] }, "m1");
    await tick();
    await runner.setPermissionMode("bypassPermissions");
    await server.request("item/fileChange/requestApproval", { threadId: "codex-thread", itemId: "x" }).answer;
    expect(approvals).toMatchObject([{ name: "ApplyPatch", safety: null, userOnly: true }]);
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

  it.each([["nimis", "grant_work_mode"], ["nimis", "end_work_mode"], ["nimis", "change_bead"], ["linked_mcp", "call_tool"]])("rejects cached %s %s calls in a resumed session", async (namespace, name) => {
    const t = await makeProject();
    const owner = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    const { runner, server, approvals } = setup({ thread: { sessionId: "codex-thread" }, nimis: nimisMcp(t.backend, owner.id) });
    server.handle("turn/start", () => ({ turn: { id: "current" } }));
    runner.send({ text: "ship it", images: [] }, "msg");
    await tick();
    expect(server.last("thread/resume")).toMatchObject({ threadId: "codex-thread" });
    const response = await server.request("item/tool/call", { threadId: "codex-thread", turnId: "current",
      namespace, tool: name, callId: "obsolete", arguments: {} }).answer;
    expect(response).toMatchObject({ result: { success: false } });
    expect(JSON.stringify(response)).toContain("no tool named " + name);
    expect(approvals).toHaveLength(0);
    await runner.stop();
    t.backend.shutdown();
  });

  it.each(["manage_project", "manage_thread", "manage_desktop_work", "propose_assistant_settings", "snooze_thread", "unsnooze_thread"])("binds %s to the current main turn through approval", async name => {
    let changeTurn = false;
    const { runner, server, tools, approvals } = setup({ thread: { permissionMode: "plan" }, approve: async (_, input) => {
      if (changeTurn) server.notify("turn/started", { threadId: "codex-thread", turn: { id: "next" } });
      return { allow: true, input };
    } });
    const action = tool(name, { shape: {} });
    tools.push(action);
    server.handle("turn/start", () => ({ turn: { id: "current" } }));
    runner.send({ text: "ship it", images: [] }, "msg");
    await tick();
    const call = { threadId: "codex-thread", turnId: "current", namespace: "nimis", tool: action.name, arguments: {} };
    if (name === "propose_assistant_settings" || name === "manage_thread" || name === "manage_project") {
      expect(await server.request("item/tool/call", { ...call, callId: "extra", arguments: { browserProfile: "alternate" } }).answer)
        .toMatchObject({ result: { success: false } });
    }
    for (const patch of [{ threadId: "child" }, { turnId: "old" }, { turnId: undefined }])
      expect(await server.request("item/tool/call", { ...call, callId: "bad", ...patch }).answer).toMatchObject({ result: { success: false } });
    expect(action.run).not.toHaveBeenCalled();
    expect(approvals).toHaveLength(0);
    expect(await server.request("item/tool/call", { ...call, callId: "ok" }).answer).toMatchObject({ result: { success: true } });
    expect(action.run).toHaveBeenCalledOnce();
    vi.mocked(action.run).mockClear();
    changeTurn = true;
    expect(await server.request("item/tool/call", { ...call, callId: "moved" }).answer).toMatchObject({ result: { success: false } });
    expect(action.run).not.toHaveBeenCalled();
    expect(approvals.map(a => a.toolUseId)).toEqual(["ok", "moved"]);
    await runner.stop();
  });

  it.each(["change_settings", "change_theme"])("refuses %s with a field it doesn't list, rather than dropping it", async (name) => {
    const { runner, server, tools } = setup({ thread: { permissionMode: "bypassPermissions" } });
    const settings = tool(name, { shape: { wakeAlarms: z.boolean().optional(), userRequested: z.boolean().optional() } });
    tools.push(settings);
    await tick();
    const call = { threadId: "codex-thread", namespace: "nimis", tool: settings.name };
    expect(await server.request("item/tool/call", { ...call, callId: "stop", arguments: { usageStopPercent: 50, userRequested: true } }).answer)
      .toMatchObject({ result: { success: false } });
    expect(await server.request("item/tool/call", { ...call, callId: "suggest", arguments: { suggestReplies: "all", userRequested: true } }).answer)
      .toMatchObject({ result: { success: false } });
    expect(settings.run).not.toHaveBeenCalled();
    expect(await server.request("item/tool/call", { ...call, callId: "ok", arguments: { wakeAlarms: true, userRequested: true } }).answer)
      .toMatchObject({ result: { success: true } });
    expect(settings.run).toHaveBeenCalledOnce();
    await runner.stop();
  });

  it.each(["propose_assistant_settings"])("cancels an outstanding %s confirmation on a different main turn", async name => {
    const { runner, server, tools } = setup({ thread: { permissionMode: "bypassPermissions" } });
    let signal: AbortSignal | undefined;
    tools.push(tool(name, { run: async (_, call) => {
      signal = call!.signal!;
      await new Promise(resolve => signal!.addEventListener("abort", resolve, { once: true }));
      return { isError: true, content: [{ type: "text", text: "Cancelled" }] };
    } }));
    server.handle("turn/start", () => ({ turn: { id: "current" } }));
    runner.send({ text: "work", images: [] }, "msg");
    await tick();
    const pending = server.request("item/tool/call", { threadId: "codex-thread", turnId: "current", namespace: "nimis",
      tool: name, callId: "change", arguments: { threadId: "target" } });
    await tick();
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "current" } });
    expect(signal?.aborted).toBe(false);
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "next" } });
    expect(signal?.aborted).toBe(true);
    expect(await pending.answer).toMatchObject({ result: { success: false } });
    await runner.stop();
  });

  it.each(["auto", "bypassPermissions"] as const)("keeps question images in the main turn in %s", async permissionMode => {
    const { server, runner, tools } = setup({ thread: { permissionMode } });
    const action = tool("ask_user", { shape: { image: z.unknown().optional(), options: z.array(z.unknown()).optional() } });
    const share = tool("share_outcome", { shape: { image: z.unknown().optional(), experience: z.unknown() } });
    tools.push(action, share);
    server.handle("turn/start", () => ({ turn: { id: "current" } }));
    runner.send({ text: "work", images: [] }, "msg");
    await tick();
    const call = (args: object, patch = {}) => server.request("item/tool/call", {
      threadId: "codex-thread", turnId: "current", callId: "ask", namespace: "nimis", tool: "ask_user", arguments: args, ...patch,
    }).answer;
    const image = { source: "tool", number: 1, alt: "Ship" };
    for (const illustrated of [{ image }, { options: [{}, { image }] }]) {
      for (const patch of [{ threadId: "child" }, { turnId: "old" }])
        expect(await call(illustrated, patch)).toMatchObject({ result: { success: false, contentItems: [{ text: expect.stringContaining("Give images by path instead.") }] } });
      expect(await call(illustrated)).toMatchObject({ result: { success: true } });
    }
    expect(await call({ options: [{}] }, { threadId: "child" })).toMatchObject({ result: { success: true } });
    const byPath = { path: "/tmp/plan.png", alt: "Ship" };
    expect(await call({ image: byPath, options: [{ image: byPath }] }, { threadId: "child" })).toMatchObject({ result: { success: true } });
    expect(action.run).toHaveBeenCalledTimes(4);
    const demo = { image, experience: { kind: "demo" } };
    for (const patch of [{ threadId: "child" }, { turnId: "old" }])
      expect(await call(demo, { tool: "share_outcome", ...patch })).toMatchObject({ result: { success: false } });
    expect(await call(demo, { tool: "share_outcome" })).toMatchObject({ result: { success: true } });
    expect(share.run).toHaveBeenCalledOnce();
    expect(await call({ ...demo, image: byPath }, { tool: "share_outcome", threadId: "child" })).toMatchObject({ result: { success: true } });
    await runner.stop();
  });

  it.each(["notify_user", "complete_worker", "watch_thread", "add_project"])("binds requested %s to the main turn", async name => {
    const { server, runner, tools } = setup({ thread: { permissionMode: "bypassPermissions" } });
    const action = tool(name, { shape: { userRequested: z.boolean().optional(), followPr: z.string().optional(), repo: z.string().optional() } });
    tools.push(action);
    server.handle("turn/start", () => ({ turn: { id: "current" } }));
    runner.send({ text: "work", images: [] }, "msg");
    await tick();
    const call = { threadId: "codex-thread", turnId: "current", namespace: "nimis", tool: name,
      arguments: name === "watch_thread" ? { followPr: "owner/repo#1" } : { userRequested: true, ...(name === "add_project" && { repo: "owner/repo" }) } };
    for (const patch of [{ threadId: "child" }, { turnId: "old" }])
      expect(await server.request("item/tool/call", { ...call, callId: "bad", ...patch }).answer).toMatchObject({ result: { success: false } });
    expect(await server.request("item/tool/call", { ...call, callId: "ok" }).answer).toMatchObject({ result: { success: true } });
    expect(action.run).toHaveBeenCalledOnce();
    await runner.stop();
  });

  it.each(["steer", "idleOnly", "overrideUsageStop"])("binds %s to the requesting Codex turn through approval", async delivery => {
    let advance = false;
    const { server, runner, tools } = setup({ thread: { permissionMode: "plan" }, approve: async (_, input) => {
      if (advance) server.notify("turn/started", { threadId: "codex-thread", turn: { id: "next" } });
      return { allow: true, input };
    } });
    tools[1].shape = { threadId: z.string(), delivery: z.string().optional(), overrideUsageStop: z.boolean().optional() };
    server.handle("turn/start", () => ({ turn: { id: "current" } }));
    runner.send({ text: "work", images: [] }, "msg");
    await tick();
    const call = { threadId: "codex-thread", turnId: "current", namespace: "nimis", tool: "send_message", arguments: { threadId: "target", ...(delivery === "overrideUsageStop" ? { overrideUsageStop: true } : { delivery }) } };
    for (const patch of [{ threadId: "child" }, { turnId: "old" }, { turnId: undefined }])
      expect(await server.request("item/tool/call", { ...call, callId: "bad", ...patch }).answer).toMatchObject({ result: { success: false } });
    expect(await server.request("item/tool/call", { ...call, callId: "ok" }).answer).toMatchObject({ result: { success: true } });
    advance = true;
    expect(await server.request("item/tool/call", { ...call, callId: "late" }).answer).toMatchObject({ result: { success: false } });
    expect(tools[1].run).toHaveBeenCalledTimes(1);
    await runner.stop();
  });

  it("shares Plan results only for the live main agent and asks on other targets and paid watches", async () => {
    const t = await makeProject();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "review", workspace: "local", permissionMode: "plan" });
    await waitFor(() => t.statusOf(id) === "idle", "review ready");
    const { server, runner, approvals } = setup({ thread: { id, permissionMode: "plan" }, nimis: nimisMcp(t.backend, id),
      approve: async () => ({ allow: false, message: "Denied" }) });
    server.handle("turn/start", () => ({ turn: { id: "current" } }));
    runner.send({ text: "review", images: [] }, "msg");
    await tick();
    let seq = 0;
    const call = async (tool: string, args: object, patch = {}) => (await server.request("item/tool/call", {
      threadId: "codex-thread", turnId: "current", namespace: "nimis", tool, arguments: args, callId: String(++seq), ...patch,
    }).answer).result;
    const outcome = { title: "Export", text: "CSV.", choices: ["Add CSV"] };
    for (const title of ["Export", "Import"]) expect(await call("share_outcome", { ...outcome, title })).toMatchObject({ success: true });
    expect(await call("edit_checklist", { add: ["Investigate"] })).toMatchObject({ success: true });
    expect(await call("rename_thread", { threadId: id, title: "Review" })).toMatchObject({ success: true });
    expect(await call("share_outcome", { ...outcome, threadId: "other" })).toMatchObject({ success: false });
    expect(await call("edit_checklist", { add: ["Mixed"], threadId: "other" })).toMatchObject({ success: false });
    expect(await call("unwatch_thread", { checks: "main", followPr: "acme/app#7" })).toMatchObject({ success: false });
    expect(approvals).toEqual([]);
    for (const patch of [{ threadId: "child" }, { turnId: "stale" }])
      expect(await call("share_outcome", { ...outcome, title: "Late" }, patch)).toMatchObject({ success: false });
    expect(await call("rename_thread", { threadId: "other", title: "Other" })).toMatchObject({ success: false });
    const watch = { threadId: "other", events: ["finished"], followPr: "acme/app#7", userRequested: true };
    expect(await call("watch_thread", watch)).toMatchObject({ success: false });
    expect(await call("watch_thread", { ...watch, checks: "main" })).toMatchObject({ success: false });
    expect(approvals.map(a => a.name)).toEqual(["share_outcome", "share_outcome", "rename_thread", "watch_thread", "watch_thread"].map(n => "mcp__nimis__" + n));
    expect(approvals.every(a => a.userOnly)).toBe(true);
    expect(t.store.dashboard.open({ threadId: id })).toHaveLength(2);
    expect(t.backend.listChecklist(id)).toMatchObject([{ text: "Investigate" }]);
    expect(t.thread(id)?.title).toBe("Review");
    await runner.stop();
    await t.backend.shutdown();
  });

  it("runs nimis's tools, asking first for one that changes things", async () => {
    const { server, runner, approvals, tools } = setup({ thread: { permissionMode: "plan" } });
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
    const { server, runner, tools } = setup({ thread: { permissionMode: "plan" }, approve: async () => ({ allow: false, message: "Not now." }) });
    await tick();
    const denied = await server.request("item/tool/call", { threadId: "codex-thread", callId: "d1", namespace: "nimis", tool: "send_message", arguments: { threadId: "abc" } }).answer;
    expect(denied.result).toEqual({ contentItems: [{ type: "inputText", text: "Not now." }], success: false });
    expect(tools[1]!.run).not.toHaveBeenCalled();
    await runner.stop();
  });

  it("asks before nimis's tools that change things only in Plan", async () => {
    for (const permissionMode of ["plan", "auto"] as const) {
      const { server, runner, approvals } = setup({ thread: { permissionMode } });
      await tick();
      await server.request("item/tool/call", { threadId: "codex-thread", callId: "d1", namespace: "nimis", tool: "send_message", arguments: { threadId: "abc" } }).answer;
      expect(approvals.map((a) => a.name), permissionMode).toEqual(permissionMode === "plan" ? ["mcp__nimis__send_message"] : []);
      await runner.stop();
    }
  });

  it("defers Plan relaunches to the relaunch policy without a preliminary prompt", async () => {
    const relaunch = tool("relaunch_nimis");
    const { server, runner, approvals } = setup({ thread: { permissionMode: "plan" }, nimis: {
      server: () => ({ name: "nimis", instructions: "", tools: [relaunch] }), call: async () => ({ content: [] }),
    } });
    await tick();
    await server.request("item/tool/call", { threadId: "codex-thread", callId: "r", namespace: "nimis",
      tool: "relaunch_nimis", arguments: { threadId: "abc" } }).answer;
    expect(approvals).toEqual([]);
    expect(relaunch.run).toHaveBeenCalledOnce();
    await runner.stop();
  });

  it("runs Plan threads read-only", async () => {
    const { server, runner } = setup({ thread: { permissionMode: "plan" } });
    runner.send({ text: "look around", images: [] }, "m1");
    await tick();
    const start = server.last("thread/start")!;
    expect(start).toMatchObject({ permissions: expect.stringMatching(/^nimis_plan_/), approvalPolicy: "on-request" });
    expect(start).not.toHaveProperty("sandbox");
    expect(start.permissions).toBe(checkConfig(start));
    expect(server.last("turn/start")).toMatchObject({ permissions: start.permissions, approvalPolicy: "on-request" });
    expect(server.last("turn/start")).not.toHaveProperty("sandboxPolicy");
    await runner.stop();
  });

  it.each(["missing", "different", "writable"])("doesn't send Plan input with a %s profile", async problem => {
    const { server, runner, exits } = setup({ thread: { permissionMode: "plan" } });
    server.handle("thread/start", p => ({
      thread: { id: "ignored" },
      activePermissionProfile: problem === "missing" ? undefined : { id: problem === "different" ? "other" : p.permissions },
      sandbox: { type: problem === "writable" ? "workspaceWrite" : "readOnly" },
    }));
    runner.send({ text: "look", images: [] }, "m");
    await tick();
    expect(server.count("turn/start")).toBe(0);
    expect(exits[0]?.message).toContain("read-only Plan");
    await runner.stop();
  });

  it("refuses to start Plan on an unrecognized server", async () => {
    const { server, runner, exits } = setup({ thread: { permissionMode: "plan" }, initialize: () => ({}) });
    runner.send({ text: "look", images: [] }, "m");
    await tick();
    expect(server.count("thread/start")).toBe(0);
    expect(exits[0]?.message).toContain("read-only Plan");
    await runner.stop();
  });

  it("keeps older servers usable in Auto but refuses a switch to Plan", async () => {
    const { server, runner } = setup({ initialize: () => ({ userAgent: "nimis/0.179.9" }) });
    await tick();
    expect(server.last("thread/start")?.config).toEqual({ "features.default_mode_request_user_input": true });
    await expect(runner.setPermissionMode("plan")).rejects.toThrow(/read-only Plan/);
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

  it.each([true, false])("offers the same input tool to both roles (assistant %s) and withdraws cancelled requests", async assistant => {
    const { runner, server, approvals } = setup({
      thread: { assistant, permissionMode: "bypassPermissions" },
      approve: (_name, _input, signal) => new Promise(resolve => signal.addEventListener("abort", () => resolve({ allow: false, message: "Cancelled" }))),
    });
    server.handle("turn/start", () => ({ turn: { id: "active" } }));
    runner.send({ text: "hi", images: [] }, "msg");
    await tick();
    expect(server.last("thread/start")?.dynamicTools).toContainEqual(expect.objectContaining({ name: "nimis_input" }));
    const call = { threadId: "codex-thread", turnId: "active", namespace: "nimis_input", tool: "ask", callId: "q", arguments: { questions: [{ question: "Why?", header: "Reason", options: [] }] } };
    expect((await server.request("item/tool/call", { ...call, turnId: "old" }).answer).result).toMatchObject({ success: false });
    const pending = server.request("item/tool/call", call);
    expect(approvals).toMatchObject([{ name: "AskUserQuestion", userOnly: false, input: { questions: [{ question: "Why?", header: "Reason" }] } }]);
    server.notify("serverRequest/resolved", { requestId: pending.id });
    expect((await pending.answer).result).toMatchObject({ success: false });
    await runner.stop();
  });

  it("declines a native secret request before displaying or recording the batch", async () => {
    const { server, runner, approvals, records } = setup();
    await tick();
    const { answer } = server.request("item/tool/requestUserInput", {
      questions: [{ id: "a", question: "Which?" }, { id: "b", question: "Private input", isSecret: true }],
    });
    expect((await answer).error?.message).toContain("cannot collect secrets");
    expect(approvals).toEqual([]);
    expect(records().map(r => r.kind)).toEqual(["session"]);
    await runner.stop();
  });

  it.each([
    { options: [{ label: "A" }, null] },
    { options: [{ label: "A" }, { label: " A " }] },
  ])("rejects malformed or indistinguishable native choices", async ({ options }) => {
    const { server, runner, approvals } = setup();
    await tick();
    const { answer } = server.request("item/tool/requestUserInput", {
      questions: [{ id: "q", question: "Which?", options }],
    });
    expect((await answer).error?.message).toContain("Invalid questions");
    expect(approvals).toEqual([]);
    await runner.stop();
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
    expect(records().find((r) => r.kind === "turn-end")).toEqual({ kind: "turn-end", ok: false, unstarted: true, failure: "Interrupted.", durationMs: 0, turns: 0, sessionCostUsd: null, answers: ["m1"], unread: ["m1"] });
    await runner.stop();
  });

  it("interrupts a turn stopped while it was starting, once Codex says which it is", async () => {
    const elicit = vi.fn<NonNullable<RunnerHooks["elicit"]>>(async () => ({ action: "decline" }));
    const { server, runner } = setup({ elicit });
    let respond!: () => void;
    server.handle("turn/start", () => new Promise((resolve) => (respond = () => resolve({ turn: { id: "turn-z" } }))));
    runner.send({ text: "hi", images: [] }, "m1");
    await tick();
    expect(server.count("turn/start")).toBe(1);
    const stopping = runner.interrupt();
    expect(server.count("turn/interrupt")).toBe(0);
    respond();
    await stopping;
    await tick();
    expect(server.last("turn/interrupt")).toEqual({ threadId: "codex-thread", turnId: "turn-z" });
    const stopped = server.request("mcpServer/elicitation/request", {
      threadId: "codex-thread", turnId: "turn-z", serverName: "example", mode: "form", message: "Continue?",
      requestedSchema: { type: "object", properties: {} },
    });
    expect((await stopped.answer).result).toEqual({ action: "cancel", content: null, _meta: null });
    expect(elicit).not.toHaveBeenCalled();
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
    await tick();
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

  it("marks a steer unread only when a Stop ended the turn before Codex reported or took it", async () => {
    const cases = [
      { status: "interrupted", accepted: true, read: false, unread: ["m2"] },
      { status: "interrupted", accepted: true, read: true, unread: undefined },
      { status: "interrupted", accepted: false, read: false, unread: ["m2"] },
      { status: "completed", accepted: false, read: false, unread: ["m2"] },
      // The turn finished as Stop was pressed. Codex took the steer and didn't say what became of it.
      { status: "completed", accepted: true, read: false, unread: undefined },
    ];
    for (const c of cases) {
      const { server, runner, records } = setup();
      server.handle("turn/steer", () => (c.accepted ? { turnId: "turn-a" } : Promise.reject(new Error("no active turn"))));
      runner.send({ text: "go", images: [] }, "m1");
      await tick();
      server.notify("turn/started", { threadId: "codex-thread", turn: { id: "turn-a" } });
      server.notify("item/started", { threadId: "codex-thread", item: { type: "userMessage", id: "u1", clientId: "m1", content: [] } });
      runner.send({ text: "also", images: [] }, "m2", "next");
      await tick();
      if (c.read) server.notify("item/started", { threadId: "codex-thread", item: { type: "userMessage", id: "u2", clientId: "m2", content: [] } });
      await runner.interrupt();
      server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "turn-a", status: c.status } });
      await tick();
      await tick();
      const end = records().find((r) => r.kind === "turn-end");
      expect(end, JSON.stringify(c)).toMatchObject({ answers: ["m1", "m2"] });
      expect(end?.kind === "turn-end" && end.unread, JSON.stringify(c)).toEqual(c.unread);
      await runner.stop();
    }
  });

  it("sends again the steers an interrupt for another message left unread, ahead of that message", async () => {
    // Whether Codex had answered m2's steer when the turn ended, and whether it had shown m2 to the model.
    for (const { answered, read } of [{ answered: true, read: false }, { answered: true, read: true }, { answered: false, read: false }]) {
      const label = JSON.stringify({ answered, read });
      const { server, runner, records } = setup();
      let turns = 0;
      server.handle("turn/start", () => ({ turn: { id: `turn-${++turns}` } }));
      server.handle("turn/steer", () => (answered ? { turnId: "turn-1" } : new Promise(() => {})));
      const completed = (id: string, status: string) => server.notify("turn/completed", { threadId: "codex-thread", turn: { id, status } });
      runner.send({ text: "go", images: [] }, "m1");
      await tick();
      server.notify("item/started", { threadId: "codex-thread", item: { type: "userMessage", id: "u1", clientId: "m1", content: [] } });
      runner.send({ text: "also", images: [] }, "m2", "next");
      await tick();
      if (read) server.notify("item/started", { threadId: "codex-thread", item: { type: "userMessage", id: "u2", clientId: "m2", content: [] } });
      await runner.interrupt({ keepUnread: true });
      completed("turn-1", "interrupted");
      await tick();
      // An unanswered steer holds the turn's end; asked again, it ends without the answer.
      if (!answered) await runner.interrupt({ keepUnread: true });
      runner.send({ text: "first", images: [] }, "m3");
      await tick();
      expect(records().filter((r) => r.kind === "turn-end"), label).toEqual([expect.objectContaining({ answers: read ? ["m1", "m2"] : ["m1"] })]);
      expect(JSON.stringify(records()), label).not.toContain("unread");
      completed("turn-2", "completed");
      await tick();
      await tick();
      expect(server.requests.filter((r) => r.method === "turn/start").map((r) => r.params.clientUserMessageId), label).toEqual(read ? ["m1", "m3"] : ["m1", "m2", "m3"]);
      await runner.stop();
    }
  });

  it("stops what waits behind a steer sent again, rather than running it next", async () => {
    for (const started of [true, false]) {
      const { server, runner, records } = setup();
      let turns = 0;
      // Without an answer to its start, the second turn is still starting when Stop comes.
      server.handle("turn/start", () => (++turns === 1 || started ? { turn: { id: `turn-${turns}` } } : new Promise((_, reject) => (refuse = () => reject(new Error("no"))))));
      let refuse!: () => void;
      const completed = (id: string) => server.notify("turn/completed", { threadId: "codex-thread", turn: { id, status: "interrupted" } });
      runner.send({ text: "go", images: [] }, "m1");
      await tick();
      runner.send({ text: "also", images: [] }, "m2", "next");
      await tick();
      await runner.interrupt({ keepUnread: true });
      runner.send({ text: "urgent", images: [] }, "m3");
      completed("turn-1");
      await tick();
      expect(server.last("turn/start")).toMatchObject({ clientUserMessageId: "m2" });
      const stopping = runner.interrupt();
      if (started) completed("turn-2");
      else refuse();
      await stopping;
      await tick();
      await tick();
      expect(server.count("turn/start"), String(started)).toBe(2);
      expect(records().flatMap((r) => (r.kind === "turn-end" ? r.answers : [])).sort(), String(started)).toEqual(["m1", "m2", "m3"]);
      await runner.stop();
    }
  });

  it.each([[true, false], [false, true]])("closes unread steers when Stop comes before or after an interrupt for another message (%s, %s)", async (...order) => {
    const { server, runner, records } = setup();
    runner.send({ text: "go", images: [] }, "m1");
    await tick();
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "turn-a" } });
    runner.send({ text: "also", images: [] }, "m2", "next");
    await tick();
    for (const keepUnread of order) await runner.interrupt({ keepUnread });
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "turn-a", status: "interrupted" } });
    await tick();
    expect(records().at(-1)).toMatchObject({ kind: "turn-end", answers: ["m1", "m2"] });
    expect(server.count("turn/start")).toBe(1);
    await runner.stop();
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

  it("keeps Auto escalations user-only with Plan pending", async () => {
    const { server, runner, approvals } = setup({ thread: { permissionMode: "auto" } });
    runner.send({ text: "work", images: [] }, "m1");
    await tick();
    await runner.setPermissionMode("plan");
    const patch = async (id: string) => {
      server.notify("item/started", { threadId: "codex-thread", item: { type: "fileChange", id, status: "inProgress", changes: [{ path: "/work/tree/a.ts", kind: { type: "add" }, diff: "x" }] } });
      await server.request("item/fileChange/requestApproval", { threadId: "codex-thread", itemId: id }).answer;
    };
    await patch("p1");
    await server.request("item/commandExecution/requestApproval", { threadId: "codex-thread", itemId: "cmd" }).answer;
    expect(approvals.map(a => [a.toolUseId, a.userOnly])).toEqual([["p1", true], ["cmd", true]]);
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "x", status: "completed" } });
    runner.send({ text: "next", images: [] }, "m2");
    await tick();
    await patch("p2");
    expect(approvals).toHaveLength(3);
    await runner.stop();
  });

  it("asks for escalated patches inside and outside the workspace in Auto", async () => {
    const { server, runner, approvals, records } = setup({ thread: { permissionMode: "auto" } });
    await tick();
    const patch = (id: string, path: string) => {
      server.notify("item/started", { threadId: "codex-thread", item: { type: "fileChange", id, status: "inProgress", changes: [{ path, kind: { type: "add" }, diff: "x\n" }] } });
      return server.request("item/fileChange/requestApproval", { threadId: "codex-thread", itemId: id }).answer;
    };
    expect((await patch("p1", "/work/tree/a.ts")).result).toEqual({ decision: "accept" });
    expect(approvals.map(a => a.toolUseId)).toEqual(["p1"]);
    expect(records()).toContainEqual(expect.objectContaining({ kind: "reply", blocks: [expect.objectContaining({ id: "p1", name: "ApplyPatch" })] }));
    expect((await patch("p2", "/home/me/.zshrc")).result).toEqual({ decision: "accept" });
    expect(approvals.map((a) => a.toolUseId)).toEqual(["p1", "p2"]);
    await runner.stop();
  });

  it("keeps a general task in its own folder without Git discovery", async () => {
    const lookup = vi.fn(async () => ["/unexpected"]);
    const { server, runner, records } = setup({ thread: { projectId: NO_PROJECT }, gitDirs: lookup });
    await vi.waitFor(() => expect(records()).toHaveLength(1));
    runner.send({ text: "report", images: [] }, "m1");
    await tick();
    expect(lookup).not.toHaveBeenCalled();
    expect(server.last("turn/start")?.sandboxPolicy).toMatchObject({ writableRoots: ["/work/tree"] });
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
    const stopping = runner.interrupt();
    fail();
    await stopping;
    await tick();
    server.handle("turn/start", () => ({ turn: { id: "turn-b" } }));
    runner.send({ text: "b", images: [] }, "m2");
    await tick();
    await tick();
    expect(server.count("turn/interrupt")).toBe(0);
    await runner.stop();
  });

  it("marks what waited for a turn that failed to start after a Stop", async () => {
    const { server, runner, records } = setup();
    let fail!: () => void;
    server.handle("turn/start", () => new Promise((_, reject) => (fail = () => reject(new Error("Nope.")))));
    server.handle("turn/steer", () => Promise.reject(new Error("no active turn")));
    runner.send({ text: "a", images: [] }, "m1");
    await tick();
    runner.send({ text: "b", images: [] }, "m2", "next");
    await tick();
    const stopping = runner.interrupt();
    fail();
    await stopping;
    await tick();
    const ends = records().flatMap((r) => (r.kind === "turn-end" ? [{ answers: r.answers, unread: r.unread }] : []));
    // Whether Codex got the first one isn't known.
    expect(ends).toEqual([{ answers: ["m1", "m2"], unread: ["m2"] }]);
    await runner.stop();
  });

  it("forgets a /compact that failed to start, so the next turn doesn't answer it", async () => {
    const { server, runner, records } = setup();
    server.handle("thread/compact/start", () => {
      throw new Error("Can't compact now.");
    });
    runner.send({ text: "/compact", images: [], compact: true }, "c1");
    await tick();
    await tick();
    expect(records().at(-1)).toMatchObject({ kind: "turn-end", ok: false, answers: ["c1"] });
    runner.send({ text: "hi", images: [] }, "m1");
    await tick();
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "x", status: "completed" } });
    await tick();
    expect(records().at(-1)).toMatchObject({ kind: "turn-end", answers: [] });
    await runner.stop();
  });

  it("can be closed once a turn ended with no command left, unless a sub-agent worked in it", async () => {
    const { server, runner } = setup();
    server.handle("thread/backgroundTerminals/list", () => ({ data: [], nextCursor: null }));
    const turn = async (id: string) => {
      runner.send({ text: "go", images: [] }, id);
      await tick();
      server.notify("turn/started", { threadId: "codex-thread", turn: { id } });
      server.notify("item/started", { threadId: "codex-thread", item: { type: "commandExecution", id: "c-" + id, command: "ls", cwd: "/tmp" } });
      expect(runner.canClose).toBe(false);
      server.notify("turn/completed", { threadId: "codex-thread", turn: { id, status: "completed" } });
      await tick();
    };
    expect(runner.canClose).toBe(false);
    await turn("turn-a");
    expect(runner.canClose).toBe(true);
    // Commands it leaves running aren't listed.
    server.notify("turn/completed", { threadId: "a-sub-agent", turn: { id: "other", status: "completed" } });
    await turn("turn-b");
    expect(runner.canClose).toBe(false);
    await runner.stop();
  });

  it("ignores other threads' turns, and queues a /compact sent to go next rather than steering it in", async () => {
    const { server, runner } = setup();
    runner.send({ text: "go", images: [] }, "m1");
    await tick();
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "turn-a" } });
    runner.send({ text: "/compact", images: [], compact: true }, "c1", "next");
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

  it("only treats questions in the current Codex thread and turn as direct", async () => {
    const { server, runner, approvals } = setup();
    server.handle("turn/start", () => ({ turn: { id: "current" } }));
    runner.send({ text: "question", images: [] }, "msg");
    await tick();
    for (const patch of [{}, { threadId: "child" }, { turnId: "old" }, { turnId: undefined }]) {
      await server.request("item/tool/requestUserInput", {
        threadId: "codex-thread", turnId: "current", ...patch,
        questions: [{ id: "db", question: "Which database?", options: [] }],
      }).answer;
    }
    expect(approvals.map(a => a.agentId)).toEqual([undefined, "external", "external", "external"]);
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

describe("dynamicTools", () => {
  it("clips a namespace description to Codex's limit and leaves short ones alone", () => {
    const long = "word ".repeat(400);
    const [clipped, short] = dynamicTools([
      { name: "big", instructions: long, tools: [] },
      { name: "small", instructions: "Use these.", tools: [] },
    ]) as { description: string }[];
    expect(clipped.description.length).toBeLessThanOrEqual(NAMESPACE_DESCRIPTION_LIMIT);
    expect(clipped.description.endsWith("…")).toBe(true);
    expect(long.startsWith(clipped.description.slice(0, -1))).toBe(true);
    expect(short.description).toBe("Use these.");
  });
});

describe("codexPolicy", () => {
  it("uses the named profile only in Plan", () => {
    const table = (["auto", "plan", "bypassPermissions"] as const).map((mode) => {
      const p = codexPolicy(mode, ["/w"], "plan_profile");
      return [mode, p.approvalPolicy, p.sandbox, p.sandboxPolicy?.type, p.permissions];
    });
    expect(table).toEqual([
      ["auto", "on-request", "workspace-write", "workspaceWrite", undefined],
      ["plan", "on-request", undefined, undefined, "plan_profile"],
      ["bypassPermissions", "never", "danger-full-access", "dangerFullAccess", undefined],
    ]);
    expect(codexPolicy("auto", ["/w"], null).sandboxPolicy).toMatchObject({ writableRoots: ["/w"] });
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



describe("codexInput", () => {
  it("sends an image-only message without an empty text part", () => {
    expect(codexInput({ text: "", images: [{ mediaType: "image/jpeg", data: "QQ==" }] })).toEqual([{ type: "image", url: "data:image/jpeg;base64,QQ==" }]);
  });
});

describe("readCodexTranscript", () => {
  it("reads every full page and distinguishes manual compaction from automatic and interrupted turns", async () => {
    const compact = { type: "contextCompaction", id: "c" };
    const server = new FakeCodexServer({
      "thread/turns/list": ({ cursor }) => cursor ? { data: [
        { items: [{ type: "userMessage", clientId: "m1" }] },
        { items: [compact], status: "completed", startedAt: 10 },
      ] } : { data: [
        { items: [{ type: "userMessage", clientId: "m2" }, compact], status: "completed", startedAt: 20 },
        { items: [compact], status: "interrupted", startedAt: 30 },
        { items: [{ type: "userMessage", clientId: null }], completedAt: 9 },
      ], nextCursor: "older" },
    });
    expect(await readCodexTranscript("t", "/work", () => server)).toEqual({
      received: new Set(["m1", "m2"]), compactedAt: null, codex: { compactStartedAt: 10000, unidentifiedThrough: 9999 },
    });
    expect(server.last("thread/turns/list")).toEqual({ threadId: "t", cursor: "older", itemsView: "full" });
    expect(server.closed).toBe(true);
  });

  it.each(["summary", "repeat", "failure"])("discards partial history on %s", async fault => {
    const server = new FakeCodexServer({
      "thread/turns/list": ({ cursor }) => {
        if (cursor && fault === "failure") throw new Error("interrupted");
        if (cursor && fault === "summary") return { data: [{ itemsView: "summary", items: [] }] };
        return { data: [{ items: [{ type: "userMessage", clientId: "old" }] }], nextCursor: "same" };
      },
    });
    expect(await readCodexTranscript("t", "/work", () => server)).toEqual({ received: new Set(), compactedAt: null });
    expect(server.count("thread/read")).toBe(0);
  });

  it("reads full legacy history only when the paging method is unavailable", async () => {
    const server = new FakeCodexServer({
      "thread/read": () => ({ thread: { turns: [{ items: [{ type: "userMessage", clientId: "m1" }] }] } }),
    });
    expect(await readCodexTranscript("t", "/work", () => server)).toEqual({ received: new Set(["m1"]), compactedAt: null, codex: {} });
    expect(server.last("thread/read")).toEqual({ threadId: "t", includeTurns: true });
  });

  it("gives up on a server that doesn't answer", async () => {
    const server = new FakeCodexServer({ "thread/turns/list": () => new Promise(() => {}) });
    expect(await readCodexTranscript("t", "/work", () => server, 10)).toEqual({ received: new Set(), compactedAt: null });
    expect(server.closed).toBe(true);
  });

  it("knows nothing when the thread can't be read", async () => {
    const server = new FakeCodexServer({
      "thread/turns/list": () => {
        throw new Error("No such thread.");
      },
    });
    expect(await readCodexTranscript("gone", "/work", () => server)).toEqual({ received: new Set(), compactedAt: null });
    expect(server.count("thread/read")).toBe(0);
  });
});

describe("a Codex thread in the backend", () => {
  it("Send now doesn't lose a message steered in just before", async () => {
    const server = new FakeCodexServer();
    let turns = 0;
    server.handle("turn/start", () => ({ turn: { id: `turn-${++turns}` } }));
    server.handle("turn/interrupt", (p) => {
      setTimeout(() => server.notify("turn/completed", { threadId: "codex-thread", turn: { id: p.turnId, status: "interrupted" } }), 0);
      return {};
    });
    const t = await makeProject({ runner: (th, hooks) => new CodexRunner(th, hooks, () => server, async () => []), backend: { findAgent: () => "/opt/codex" } });
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "go", workspace: "local", provider: "codex" });
    const started = () => server.requests.filter((r) => r.method === "turn/start").map((r) => JSON.stringify(r.params.input));
    /** The model reads the message its turn began with. */
    const read = async (turn: number) => {
      await waitFor(() => started().length === turn, `turn ${turn}`);
      server.notify("turn/started", { threadId: "codex-thread", turn: { id: `turn-${turn}` } });
      server.notify("item/started", { threadId: "codex-thread", item: { type: "userMessage", id: `u${turn}`, clientId: server.last("turn/start")!.clientUserMessageId, content: [] } });
      await tick();
    };
    await read(1);
    await t.steer(id, "steered");
    t.backend.sendMessage(id, "urgent");
    await t.backend.sendQueuedMessage(t.backend.getQueue(id).items[0].id, "now");
    for (const turn of [2, 3]) {
      await read(turn);
      server.notify("turn/completed", { threadId: "codex-thread", turn: { id: `turn-${turn}`, status: "completed" } });
    }
    await waitFor(() => t.statusOf(id) === "idle", "both to be answered");
    expect(started()[1]).toContain("steered");
    expect(started()[2]).toContain("urgent");
    expect(started()).toHaveLength(3);
    t.backend.shutdown();
  });

  it("declines a bypass sandbox request immediately and explains Reject to the requesting turn", async () => {
    const server = new FakeCodexServer();
    server.handle("turn/start", () => ({ turn: { id: "turn-a" } }));
    const t = await makeProject({ runner: (th, hooks) => new CodexRunner(th, hooks, () => server, async () => []), backend: { findAgent: () => "/opt/codex" } });
    await t.backend.updateSettings({ providers: ["claude", "codex"], bypassAsks: "reject" });
    await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local", provider: "codex", permissionMode: "bypassPermissions" });
    await waitFor(() => server.count("turn/start") === 1, "the first turn");
    const threadId = "codex-thread";
    server.notify("turn/started", { threadId, turn: { id: "turn-a" } });
    const deny = (turnId: string) => server.request("item/permissions/requestApproval", {
      threadId, turnId, itemId: turnId, permissions: { network: { enabled: true } },
    }).answer;
    expect((await deny("turn-a")).result).toEqual({ permissions: {}, scope: "turn" });
    expect(t.backend.pendingApprovals()).toEqual([]);
    expect(server.last("turn/steer")).toMatchObject({ expectedTurnId: "turn-a", input: [expect.objectContaining({
      text: expect.stringMatching(/^Denied by Nimis: .*sandbox/),
    })] });
    expect((await deny("older")).result).toEqual({ permissions: {}, scope: "turn" });
    expect(server.count("turn/steer")).toBe(1);
    await t.backend.shutdown();
  });

  it("adds what nimis has to tell the agent to the conversation once a command ends, without a steer", async () => {
    const note = vi.fn((): string | undefined => undefined);
    const { server, runner } = setup({ note });
    server.handle("turn/start", () => ({ turn: { id: "turn-a" } }));
    runner.send({ text: "hi", images: [] }, "m1");
    await waitFor(() => server.count("turn/start") === 1, "the turn");
    const threadId = "codex-thread";
    server.notify("turn/started", { threadId, turn: { id: "turn-a" } });
    const command = (method: string, id: string) => server.notify(method, { threadId, turnId: "turn-a", item: { type: "commandExecution", id, command: "npm test", status: method === "item/started" ? "inProgress" : "completed", exitCode: 0 } });
    command("item/started", "c1");
    command("item/completed", "c1");
    await tick();
    expect(note).toHaveBeenCalledExactlyOnceWith();
    expect(server.count("thread/inject_items")).toBe(0);
    note.mockReturnValueOnce("Slot freed.");
    // An app server without it answers with an error, which ends nothing.
    server.handle("thread/inject_items", () => { throw new Error("unknown variant"); });
    command("item/started", "c2");
    command("item/completed", "c2");
    await tick();
    expect(server.last("thread/inject_items")).toEqual({ threadId, items: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Slot freed." }] }] });
    command("item/started", "c3");
    command("item/completed", "c3");
    await tick();
    expect(note).toHaveBeenCalledTimes(3);
    expect(server.count("thread/inject_items")).toBe(1);
    // A task's news may be a background command's end.
    server.notify("item/started", { threadId, item: { type: "subAgentActivity", id: "s1", kind: "started", agentThreadId: "sub", agentPath: "reviewer" } });
    await tick();
    const before = note.mock.calls.length;
    expect(before).toBeGreaterThan(3);
    // So may a sub-agent's command.
    for (const [method, status] of [["item/started", "inProgress"], ["item/completed", "completed"]]) {
      server.notify(method, { threadId: "sub", turnId: "sub-turn", item: { type: "commandExecution", id: "c4", command: "npm test", status, exitCode: 0 } });
    }
    await tick();
    expect(note.mock.calls.length).toBeGreaterThan(before);
    expect(server.count("turn/steer")).toBe(0);
    await runner.stop();
  });

  it("gives a sub-agent's tool call the id its thread event has", async () => {
    const { server, runner, events, tools } = setup();
    const ask = tool("list_threads", { shape: {} });
    tools.push(ask);
    server.handle("turn/start", () => ({ turn: { id: "turn-a" } }));
    runner.send({ text: "hi", images: [] }, "m1");
    await waitFor(() => server.count("turn/start") === 1, "the turn");
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "turn-a" } });
    server.notify("item/started", { threadId: "codex-thread", item: { type: "subAgentActivity", id: "s1", kind: "started", agentThreadId: "sub", agentPath: "reviewer" } });
    server.notify("item/started", { threadId: "sub", turnId: "sub-turn", item: { type: "dynamicToolCall", id: "call-1", namespace: "nimis", tool: ask.name, arguments: {} } });
    await server.request("item/tool/call", { threadId: "sub", turnId: "sub-turn", namespace: "nimis", tool: ask.name, callId: "call-1", arguments: {} }).answer;
    const ids = events.flatMap((e) => (e.type === "record" && e.event.kind === "reply" && e.event.agent ? e.event.blocks.flatMap((b) => (b.type === "tool" ? [b.id] : [])) : []));
    expect(ids).toHaveLength(1);
    expect(vi.mocked(ask.run).mock.calls[0][1]).toMatchObject({ toolUseId: ids[0] });
    await runner.stop();
  });

  it("asks what to tell the agent only once nimis has the command's end", async () => {
    let ended = false;
    const { server, runner, events } = setup({ note: () => (ended = events.some((e) => e.type === "record" && e.event.kind === "tool-results")) ? "Slot freed." : undefined });
    server.handle("turn/start", () => ({ turn: { id: "turn-a" } }));
    runner.send({ text: "hi", images: [] }, "m1");
    await waitFor(() => server.count("turn/start") === 1, "the turn");
    const threadId = "codex-thread";
    server.notify("turn/started", { threadId, turn: { id: "turn-a" } });
    for (const [method, status] of [["item/started", "inProgress"], ["item/completed", "completed"]]) {
      server.notify(method, { threadId, turnId: "turn-a", item: { type: "commandExecution", id: "c1", command: "npm test", status, exitCode: 0 } });
    }
    await tick();
    expect(ended).toBe(true);
    expect(server.count("thread/inject_items")).toBe(1);
    await runner.stop();
  });

  it("adds a note while a command runs, but not outside a turn", async () => {
    const note = vi.fn((): string | undefined => "A message waits.");
    const { server, runner } = setup({ note });
    server.handle("turn/start", () => ({ turn: { id: "turn-a" } }));
    server.handle("thread/inject_items", () => ({}));
    runner.checkNotes();
    runner.send({ text: "hi", images: [] }, "m1");
    runner.checkNotes();
    await waitFor(() => server.count("turn/start") === 1, "the turn");
    expect(note).not.toHaveBeenCalled();
    const threadId = "codex-thread";
    server.notify("turn/started", { threadId, turn: { id: "turn-a" } });
    server.notify("item/started", { threadId, turnId: "turn-a", item: { type: "commandExecution", id: "c1", command: "gh pr checks 1 --watch", status: "inProgress" } });
    await tick();
    expect(server.count("thread/inject_items")).toBe(0);
    runner.checkNotes();
    expect(server.last("thread/inject_items")).toEqual({ threadId, items: [{ type: "message", role: "user", content: [{ type: "input_text", text: "A message waits." }] }] });
    // Neither a new turn nor an end to the command.
    expect(["turn/steer", "turn/interrupt", "thread/backgroundTerminals/terminate"].map((method) => server.count(method))).toEqual([0, 0, 0]);
    server.notify("turn/completed", { threadId, turn: { id: "turn-a", status: "completed" } });
    await tick();
    const before = note.mock.calls.length;
    runner.checkNotes();
    expect(note).toHaveBeenCalledTimes(before);
    // Nor while it compacts, which would lose it.
    runner.send({ text: "/compact", images: [], compact: true }, "c1");
    await waitFor(() => server.count("thread/compact/start") === 1, "the compaction");
    server.notify("turn/started", { threadId, turn: { id: "turn-b" } });
    await tick();
    runner.checkNotes();
    expect(note).toHaveBeenCalledTimes(before);
    await runner.stop();
  });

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
    expect(await deny("commandExecution", "  use $docs instead  ")).toEqual({ decision: "decline" });
    expect(server.last("turn/steer")).toEqual({
      threadId, expectedTurnId: "turn-a", input: codexInput({ text: "Denied Bash: use $docs instead", images: [], fromUser: true }),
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

  async function steeringPeers(server: FakeCodexServer, mode: Thread["permissionMode"] = "auto") {
    const t = await makeProject({
      runner: (th, hooks) => th.provider === "codex" ? new CodexRunner(th, hooks, () => server, async () => []) : new FakeRunner(th, hooks),
      backend: { findAgent: () => "/opt/codex" },
    });
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    const common = { projectId: t.project.id, prompt: "slow", workspace: "local" as const };
    const caller = await t.backend.createThread({ ...common, provider: "claude", permissionMode: "auto" });
    const { id } = await t.backend.createThread({ ...common, provider: "codex", permissionMode: mode });
    await waitFor(() => server.count("turn/start") === 1, "starting");
    const steer = () => nimisMcp(t.backend, caller.id).call("send_message", { threadId: id, text: "correction", delivery: "steer" });
    return { ...t, id, steer, caller };
  }

  it("keeps a retried steer’s previews out of an intervening provider turn and excludes late results", async () => {
    const server = new FakeCodexServer();
    const threadId = "codex-thread";
    server.handle("turn/start", () => ({ turn: { id: "first" } }));
    server.handle("turn/steer", () => { throw new Error("No active turn."); });
    const { backend, id } = await steeringPeers(server);
    const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4c+cOAAWAAr+nwcFpAAAAAElFTkSuQmCC";
    const screenshot = (turnId: string) => server.notify("item/completed", { threadId, turnId, item: {
      type: "mcpToolCall", id: "shot-" + turnId, result: { content: [{ type: "image", mimeType: "image/png", data }] },
    } });
    server.notify("turn/started", { threadId, turn: { id: "first" } });
    server.notify("item/started", { threadId, item: { type: "userMessage", id: "u", clientId: server.last("turn/start")!.clientUserMessageId } });
    backend.sendUserMessage(id, "Compare", [{ kind: "upload", name: "original.png", mediaType: "image/png", data }]);
    await backend.sendQueuedMessage(backend.getQueue(id).items[0].id, "steer");
    await waitFor(() => server.count("turn/steer") === 1, "steer");
    let release!: () => void;
    server.handle("thread/backgroundTerminals/list", () => new Promise(resolve => {
      release = () => resolve({ data: [], nextCursor: null });
    }));
    server.notify("turn/completed", { threadId, turn: { id: "first", status: "completed" } });
    await tick();
    server.notify("turn/started", { threadId, turn: { id: "own" } });
    screenshot("own");
    server.handle("thread/backgroundTerminals/list", () => ({ data: [], nextCursor: null }));
    release();
    await tick();
    expect(() => backend.numberedImage(id, "attachment", 1).file).toThrow(/active turn/);
    server.handle("turn/start", () => ({ turn: { id: "retry" } }));
    server.notify("turn/completed", { threadId, turn: { id: "own", status: "completed" } });
    await waitFor(() => server.count("turn/start") === 2, "retried steer");
    // Requests are counted synchronously. Previews wait for the matching server response.
    await tick();
    server.notify("turn/started", { threadId, turn: { id: "retry" } });
    expect(backend.toolImage(id, backend.numberedImage(id, "attachment", 1).file)).toBe("data:image/png;base64," + data);
    screenshot("first");
    expect(() => backend.numberedImage(id, "tool", 1).file).toThrow(/No saved image/);
    screenshot("retry");
    expect(backend.numberedImage(id, "tool", 1).file).toBe(backend.numberedImage(id, "attachment", 1).file);
    server.notify("turn/started", { threadId, turn: { id: "replacement" } });
    for (const source of ["attachment", "tool"] as const)
      expect(() => backend.numberedImage(id, source, 1).file).toThrow(/active turn/);
    backend.shutdown();
  });

  it("doesn't pass on a watching thread's denial reason as the user's message", async () => {
    const server = new FakeCodexServer();
    server.handle("turn/start", () => ({ turn: { id: "active" } }));
    server.handle("turn/steer", () => ({ turnId: "active" }));
    const t = await steeringPeers(server);
    const context = { threadId: "codex-thread", turnId: "active" };
    server.notify("turn/started", { ...context, turn: { id: "active" } });
    t.backend.watchThread(t.caller.id, t.id, ["needs-input"]);
    const deny = async (itemId: string, by: (id: string) => void) => {
      const { answer } = server.request("item/commandExecution/requestApproval", { ...context, itemId });
      by(t.backend.pendingApprovals()[0].id);
      return (await answer).result;
    };
    expect(await deny("first", id => t.backend.answerForThread(t.caller.id, t.id, id, { allow: false, message: "use the staging folder" }))).toEqual({ decision: "decline" });
    expect(t.backend.getEvents(t.id).find(e => e.event.kind === "auto-answered")?.event).toMatchObject({ allowed: false, byThread: t.caller.id });
    await tick();
    expect(server.count("turn/steer")).toBe(0);
    // The same words from the user do reach the turn.
    expect(await deny("second", id => t.backend.resolveApproval(id, false, "use the staging folder"))).toEqual({ decision: "decline" });
    expect(server.count("turn/steer")).toBe(1);
    expect(JSON.stringify(server.last("turn/steer"))).toContain("use the staging folder");
  });

  it.each(["native", "legacy", "dynamic"])("lets a watcher answer blocking %s questions in Default", async route => {
    const server = new FakeCodexServer();
    server.handle("turn/start", () => ({ turn: { id: "active" } }));
    const t = await steeringPeers(server);
    const context = { threadId: "codex-thread", turnId: "active" };
    server.notify("turn/started", { ...context, turn: { id: "active" } });
    const watchers = [t.caller.id, (await t.backend.createAssistant({ permissionMode: "auto" })).id];
    for (const watcher of watchers) t.backend.watchThread(watcher, t.id, ["needs-input"]);
    const questions = [{ question: "Why?", options: [] }];
    for (const watcher of watchers) {
      const optional = server.request("item/tool/requestUserInput", { ...context, itemId: watcher, isBlocking: false, questions: [{ id: "reason", ...questions[0] }] });
      t.backend.answerForThread(watcher, t.id, t.backend.pendingApprovals()[0].id, { allow: true, answers: { "Why?": "advice" } });
      expect((await optional.answer).result).toMatchObject({ answers: { reason: { answers: [expect.stringMatching(new RegExp(`^Answer from watching thread ${watcher}.*: advice$`))] } } });
    }
    expect(t.backend.getEvents(t.id).some(e => e.event.kind === "user-answer")).toBe(false);
    const { answer } = route !== "dynamic"
      ? server.request("item/tool/requestUserInput", { ...context, itemId: "q", ...(route === "native" && { isBlocking: true }), questions: [{ id: "reason", question: "Why?", options: null }] })
      : server.request("item/tool/call", { ...context, namespace: "nimis_input", tool: "ask", callId: "q", arguments: { questions } });
    const [request] = t.backend.pendingApprovals();
    // Like Claude Code's AskUserQuestion, a blocking question is a watching thread's to answer too.
    t.backend.answerForThread(watchers[1], t.id, request.id, { allow: true, answers: { "Why?": "assistant reply" } });
    expect(t.backend.pendingApprovals()).toEqual([]);
    if (route !== "dynamic") {
      expect((await answer).result).toEqual({ answers: { reason: { answers: [`Answer from watching thread ${watchers[1]}: assistant reply`] } } });
      server.notify("turn/completed", { ...context, turn: { id: "active", status: "completed" } });
      const tools = buildItems(t.backend.getEvents(t.id)).flatMap(row => row.kind === "tools" ? row.tools : []);
      expect(toolCallState(tools.find(tool => tool.id === "q")!, false, false)).toBe("output-available");
    } else expect((await answer).result).toMatchObject({ success: true });
    t.backend.shutdown();
  });

  it.each([false, true])("waits for complete answers in Default even when Codex offers only async input (assistant=%s)", async assistant => {
    const server = new FakeCodexServer();
    server.handle("turn/start", () => ({ turn: { id: "active" } }));
    const project = await makeProject({
      runner: (th, hooks) => new CodexRunner(th, hooks, () => server, async () => []),
      backend: { findAgent: () => "/opt/codex" },
    });
    await project.backend.updateSettings({ providers: ["claude", "codex"] });
    const settings = { provider: "codex", permissionMode: "auto" } as const;
    const { id } = assistant
      ? await project.backend.createAssistant(settings)
      : await project.backend.createThread({ ...settings, projectId: project.project.id, prompt: "first", workspace: "local" });
    if (assistant) project.backend.sendUserMessage(id, "first");
    await waitFor(() => server.count("turn/start") === 1, "starting");
    const t = { ...project, id };
    const context = { threadId: "codex-thread", turnId: "active" };
    server.notify("turn/started", { ...context, turn: { id: "active" } });
    const questions = [{ question: "Which?", options: ["A", "B"] }, { question: "Why?", options: [] }];
    const call = { ...context, namespace: "nimis_input", tool: "ask", callId: "q", arguments: { questions } };
    for (const patch of [
      { turnId: "old" }, { threadId: "child" }, { arguments: { questions: [] } },
      { arguments: { questions: [{ question: "Which?", options: ["A", " A "] }] } },
    ]) {
      expect((await server.request("item/tool/call", { ...call, ...patch }).answer).result).toMatchObject({ success: false });
    }
    expect(t.backend.pendingApprovals()).toEqual([]);
    server.notify("item/started", { ...context, item: { type: "dynamicToolCall", id: "q", ...call } });
    const { answer } = server.request("item/tool/call", call);
    const received = vi.fn();
    void answer.then(received);
    await tick();
    const [request] = t.backend.pendingApprovals();
    expect(request).toMatchObject({ toolName: "AskUserQuestion", toolUseId: "q", threadId: t.id });
    expect(t.statusOf(t.id)).toBe("awaiting-approval");
    expect(() => t.backend.resolveApproval(request.id, true)).toThrow(/Answer/);
    expect(() => t.backend.answerQuestion(request.id, { "Which?": "A" })).toThrow(/Why/);
    await tick();
    expect(received).not.toHaveBeenCalled();
    const answers = { "Which?": "B", "Why?": "my choice" };
    t.backend.answerQuestion(request.id, answers);
    const result = (await answer).result;
    expect(result).toEqual({ success: true, contentItems: [{ type: "inputText", text: JSON.stringify(answers) }] });
    server.notify("item/completed", { ...context, item: { type: "dynamicToolCall", id: "q", ...call, ...result as object } });
    const tools = buildItems(t.backend.getEvents(t.id)).flatMap(row => row.kind === "tools" ? row.tools : []);
    expect(tools).toMatchObject([{ id: "q", name: "AskUserQuestion", input: { questions: [
      { question: "Which?", options: [{ label: "A" }, { label: "B" }] }, { question: "Why?", options: [] },
    ] }, result: { isError: false } }]);
    expect(t.backend.getEvents(t.id).map(e => e.event)).toContainEqual(expect.objectContaining({ kind: "user-answer" }));
    expect(t.backend.pendingApprovals()).toEqual([]);
    const again = server.request("item/tool/call", { ...call, callId: "again" });
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false);
    expect((await again.answer).result).toMatchObject({ success: false });
    t.backend.shutdown();
  });

  it("keeps real tool namespace descriptions within the Codex startup limit", async () => {
    const server = new FakeCodexServer();
    const t = await steeringPeers(server);
    const start = server.last("thread/start")!;
    expect(start.developerInstructions).toContain("Do not seek extra permission for work the user requested");
    expect(start.developerInstructions).toContain("Existing decisions need no reconfirmation");
    const namespaces = start.dynamicTools as { name: string; description: string }[];
    expect(namespaces).toContainEqual(expect.objectContaining({
      type: "namespace", name: "nimis", description: nimisMcp(t.backend, t.id).server().instructions,
    }));
    for (const { name, description } of namespaces) {
      expect(description.length, name).toBeLessThanOrEqual(1024);
      // The question tool's says less, since its rules follow the thread's setting.
      if (name === "nimis_input") expect(description).toMatch(/stop the thread until the user answers/);
      else expect(start.developerInstructions).toContain(description);
    }
    t.backend.shutdown();
  });

  it("steers a ready Codex peer once under its current policy", async () => {
    const server = new FakeCodexServer();
    server.handle("turn/start", () => ({ turn: { id: "active" } }));
    const t = await steeringPeers(server);
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "active" } });
    expect((await t.steer()).content[0].text).toContain("Steering requested");
    expect(server.count("turn/steer")).toBe(1);
    expect(server.last("turn/steer")).toMatchObject({ expectedTurnId: "active" });
    expect(t.backend.getQueue(t.id).items).toHaveLength(0);
    t.backend.shutdown();
  });

  it("keeps a queued /compact editable during a steerable turn and starts it once after", async () => {
    const server = new FakeCodexServer();
    const t = await steeringPeers(server);
    const turn = server.last("turn/start")!;
    const turnId = "ordinary";
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: turnId } });
    server.notify("item/started", { threadId: "codex-thread", item: { type: "userMessage", clientId: turn.clientUserMessageId } });
    t.backend.sendMessage(t.id, "/compact");
    const queued = t.backend.getQueue(t.id).items[0];
    await expect(t.backend.sendQueuedMessage(queued.id, "steer")).rejects.toThrow(/stays queued/);
    expect(t.backend.getQueue(t.id).items).toEqual([queued]);
    expect(server.count("turn/steer")).toBe(0);
    expect(server.count("thread/compact/start")).toBe(0);
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: turnId, status: "completed" } });
    await waitFor(() => server.count("thread/compact/start") === 1, "queued compact");
    expect(t.backend.getQueue(t.id).items).toEqual([]);
    t.backend.shutdown();
  });

  it("reads another thread's /compact as a message", async () => {
    const server = new FakeCodexServer();
    const t = await steeringPeers(server);
    const turn = server.last("turn/start")!;
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "ordinary" } });
    server.notify("item/started", { threadId: "codex-thread", item: { type: "userMessage", clientId: turn.clientUserMessageId } });
    const sent = await nimisMcp(t.backend, t.caller.id).call("send_message", { threadId: t.id, text: "/compact" });
    expect(sent.isError).toBeFalsy();
    const turns = server.count("turn/start");
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "ordinary", status: "completed" } });
    await waitFor(() => server.count("turn/start") === turns + 1, "the message");
    expect(server.count("thread/compact/start")).toBe(0);
    t.backend.shutdown();
  });

  it("keeps Plan approvals manual, and the stopped queue paused on leaving Plan", async () => {
    const server = new FakeCodexServer({ "turn/start": () => ({ turn: { id: "active" } }) });
    const { backend, id } = await steeringPeers(server, "plan");
    await backend.updateSettings({ bypassAsks: "approve" });
    const threadId = "codex-thread";
    server.notify("turn/started", { threadId, turn: { id: "active" } });
    server.notify("item/started", { threadId, item: { type: "userMessage", clientId: server.last("turn/start")!.clientUserMessageId } });
    const { answer } = server.request("item/commandExecution/requestApproval", {
      threadId, turnId: "active", itemId: "cmd", command: "ls", proposedExecpolicyAmendment: ["ls"],
    });
    await waitFor(() => backend.pendingApprovals().length === 1, "Plan approval");
    await expect(backend.setPermissionMode(id, "auto")).rejects.toThrow(/Stop the Codex turn/);
    backend.resolveApproval(backend.pendingApprovals()[0].id, false);
    expect((await answer).result).toEqual({ decision: "decline" });
    backend.sendMessage(id, "later");
    await backend.interruptThread(id, { pauseQueue: true });
    server.notify("turn/completed", { threadId, turn: { id: "active", status: "interrupted" } });
    await waitFor(() => backend.getThread(id)?.status === "idle", "stopped turn");
    await backend.setPermissionMode(id, "auto");
    expect(backend.getQueue(id)).toMatchObject({ paused: expect.any(String), items: [{ text: "later" }] });
    expect(server.closed).toBe(false);
    expect(server.count("turn/start")).toBe(1);
    backend.resumeQueue(id);
    await waitFor(() => server.count("turn/start") === 2, "explicit resume");
    expect(server.last("turn/start")!.sandboxPolicy).toMatchObject({ type: "workspaceWrite" });
    await backend.shutdown();
  });

  it("keeps manual steering queued while a Codex approval is pending", async () => {
    const server = new FakeCodexServer();
    const { backend, id } = await steeringPeers(server);
    const threadId = "codex-thread";
    server.notify("turn/started", { threadId, turn: { id: "active" } });
    const { answer } = server.request("item/commandExecution/requestApproval", { threadId, turnId: "active", itemId: "cmd", command: "ls" });
    await waitFor(() => backend.pendingApprovals().length === 1, "pending approval");
    backend.sendMessage(id, "correction");
    const queued = backend.getQueue(id).items[0];
    await expect(backend.sendQueuedMessage(queued.id, "steer")).rejects.toThrow(/stays queued/);
    expect(backend.getQueue(id).items).toEqual([queued]);
    expect(server.count("turn/steer")).toBe(0);
    backend.resolveApproval(backend.pendingApprovals()[0].id, false);
    await answer;
    await backend.sendQueuedMessage(queued.id, "steer");
    expect(server.count("turn/steer")).toBe(1);
    backend.shutdown();
  });

  it("keeps a manual correction queued until the selected Codex policy takes effect", async () => {
    const server = new FakeCodexServer();
    server.handle("turn/start", () => ({ turn: { id: "active" } }));
    const t = await steeringPeers(server, "bypassPermissions");
    const { id } = t;
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "active" } });
    server.notify("item/started", { threadId: "codex-thread", item: { type: "userMessage", clientId: server.last("turn/start")!.clientUserMessageId } });
    await t.backend.setPermissionMode(id, "auto");
    t.backend.sendMessage(id, "correction");
    const queued = t.backend.getQueue(id).items[0];
    expect(() => t.backend.updateQueuedMessage(queued.id, { editor: "phone", text: "/compact", attachments: [{ kind: "staged", name: "a", size: 1, upload: "unused" }] })).toThrow(/Remove attachments/);
    await expect(t.backend.sendQueuedMessage(queued.id, "steer")).rejects.toThrow(/stays queued/);
    expect(t.backend.getQueue(id).items).toEqual([queued]);
    expect(server.count("turn/steer")).toBe(0);
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "active", status: "completed" } });
    await waitFor(() => server.count("turn/start") === 2, "queued correction");
    expect(server.last("turn/start")).toMatchObject({ clientUserMessageId: queued.id, approvalPolicy: "on-request" });
    t.backend.shutdown();
  });

  it("publishes a Codex model reroute only for its own active turn and preserves the selection", async () => {
    const server = new FakeCodexServer();
    const { backend, id, events } = await steeringPeers(server);
    const selected = backend.getThread(id)!.model;
    const threadId = "codex-thread";
    server.notify("turn/started", { threadId, turn: { id: "current" } });
    const reroute = { threadId, turnId: "current", fromModel: selected, toModel: "gpt-6-luna" };
    server.notify("model/rerouted", { ...reroute, threadId: "child" });
    server.notify("model/rerouted", { ...reroute, turnId: "previous" });
    expect(backend.getThread(id)?.activeSettings?.model).toBe(selected);
    server.notify("model/rerouted", reroute);
    const last = events.findLast(e => e.type === "thread-updated" && e.thread.id === id);
    expect(last).toMatchObject({ thread: { model: selected, activeSettings: { model: reroute.toModel } } });
    expect(backend.getThread(id)?.activeSettings?.model).toBe(reroute.toModel);
    // A second line in the same chunk can run before the RPC awaiting its reply resumes.
    server.handle("turn/settings/update", () => {
      queueMicrotask(() => queueMicrotask(() => server.notify("model/rerouted", {
        ...reroute, fromModel: "gpt-6-sol", toModel: "other-model",
      })));
      return { status: "applied" };
    });
    await backend.setModel(id, "gpt-6-sol");
    expect(backend.getThread(id)).toMatchObject({ model: "gpt-6-sol", activeSettings: { model: "other-model" } });
    backend.shutdown();
  });

  it("distinguishes live, rejected and next-turn settings on reconnect and completion", async () => {
    const server = new FakeCodexServer();
    const { backend, id, events } = await steeringPeers(server);
    const clientId = server.last("turn/start")!.clientUserMessageId;
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "active" } });
    server.notify("item/started", { threadId: "codex-thread", item: { type: "userMessage", id: "first", clientId, content: [] } });
    const current = () => backend.listThreads().find(t => t.id === id)!;
    const published = () => events.flatMap(e => e.type === "thread-updated" && e.thread.id === id ? [e.thread] : []).at(-1);
    expect(published()).toEqual(current());
    const original = current().activeSettings!;
    expect(original.model).toBe(current().model);
    await expect(backend.setPermissionMode(id, "bypassPermissions")).rejects.toThrow(/increasing permissions/);
    await backend.setEffort(id, "low");
    expect(current().activeSettings?.effort).toBe("low");
    expect(published()).toEqual(current());
    server.handle("turn/settings/update", () => { throw new Error("invalid model"); });
    await expect(backend.setModel(id, "gpt-6-sol")).rejects.toThrow("invalid model");
    expect(current().model).toBe(original.model);
    server.handle("turn/settings/update", () => ({}));
    await expect(backend.setModel(id, "gpt-6-sol")).rejects.toThrow(/did not confirm/);
    expect(current()).toMatchObject({ model: original.model, activeSettings: { ...original, effort: "low" } });
    server.handle("turn/settings/update", () => ({ status: "targetUnavailable" }));
    await backend.setModel(id, "gpt-6-sol");
    server.handle("turn/settings/update", () => { throw Object.assign(new Error("unknown method"), { code: -32601 }); });
    await backend.setEffort(id, "high");
    await backend.setPermissionMode(id, "plan");
    expect(current()).toMatchObject({
      model: "gpt-6-sol", effort: "high", permissionMode: "plan",
      activeSettings: { ...original, effort: "low" },
    });
    expect(published()).toEqual(current());
    const mcp = nimisMcp(backend, id);
    const details = async (name: "current_thread" | "get_thread") =>
      JSON.parse((await mcp.call(name, name === "current_thread" ? {} : { threadId: id })).content[0].text);
    for (const name of ["current_thread", "get_thread"] as const) {
      expect(await details(name)).toMatchObject({ permissionMode: "plan", effort: "high", activeSettings: { ...original, effort: "low" } });
    }
    let answer!: () => void;
    server.handle("turn/settings/update", () => new Promise(resolve => { answer = () => resolve({ status: "applied" }); }));
    const change = backend.setEffort(id, "low");
    await expect(backend.setEffort(id, "medium")).rejects.toThrow(/in progress/);
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "active", status: "completed" } });
    expect(current().activeSettings).toBeUndefined();
    expect(published()?.activeSettings).toBeUndefined();
    expect(await details("current_thread")).not.toHaveProperty("activeSettings");
    backend.sendMessage(id, "again");
    await waitFor(() => server.count("turn/start") === 2, "next turn");
    expect(server.last("turn/start")).toMatchObject({ model: "gpt-6-sol", effort: "high", permissions: checkConfig(server.last("thread/start")!, { [backend["accounts"].guarded()]: "deny" }) });
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "second" } });
    expect(published()).toEqual(current());
    answer();
    await change;
    expect(published()).toMatchObject({ effort: "low", activeSettings: { effort: "high" } });
    backend.shutdown();
  });

  it("queues steering after a Codex permission downgrade until the new policy applies", async () => {
    const server = new FakeCodexServer();
    server.handle("turn/start", () => ({ turn: { id: "active" } }));
    const t = await steeringPeers(server, "bypassPermissions");
    const { id } = t;
    const clientId = server.last("turn/start")!.clientUserMessageId;
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "active" } });
    server.notify("item/started", { threadId: "codex-thread", item: { type: "userMessage", id: "first", clientId, content: [] } });
    expect(server.last("turn/start")).toMatchObject({ sandboxPolicy: { type: "dangerFullAccess" } });
    await t.backend.setPermissionMode(id, "auto");
    const receipt = await t.steer();
    expect(server.count("turn/steer")).toBe(0);
    const queued = JSON.parse(receipt.content[0].text);
    expect(queued.status).toBe("Queued");
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "active", status: "completed" } });
    await waitFor(() => server.count("turn/start") === 2, "queued turn");
    expect(server.last("turn/start")).toMatchObject({ clientUserMessageId: queued.messageId, approvalPolicy: "on-request" });
    t.backend.shutdown();
  });

  it.each([true, false])("propagates a deferred Stop refusal and holds failed work (retry %s)", async retry => {
    const server = new FakeCodexServer();
    let start!: () => void;
    server.handle("turn/start", () => new Promise(resolve => { start = () => resolve({ turn: { id: "startup" } }); }));
    server.handle("turn/interrupt", () => { throw new Error("refused"); });
    const { id, backend } = await steeringPeers(server);
    backend.sendMessage(id, "waiting");
    const stopping = backend.interruptThread(id);
    start();
    await expect(stopping).rejects.toThrow(/refused/);
    if (retry) {
      server.handle("turn/interrupt", () => ({}));
      await backend.interruptThread(id);
    }
    expect(server.count("turn/interrupt")).toBe(retry ? 2 : 1);
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "startup", status: retry ? "interrupted" : "failed" } });
    if (retry) {
      await waitFor(() => server.count("turn/start") === 2, "next turn");
      expect(backend.getQueue(id).items).toEqual([]);
    } else {
      await waitFor(() => backend.getThread(id)?.status === "error", "failure");
      expect(backend.getQueue(id)).toMatchObject({ paused: expect.stringMatching(/continues/), items: [{ text: "waiting" }] });
    }
    backend.shutdown();
  });

  it("keeps a failure hold even when the interrupt rejects after the failed result", async () => {
    const server = new FakeCodexServer();
    server.handle("turn/start", () => ({ turn: { id: "active" } }));
    let refuse!: () => void;
    server.handle("turn/interrupt", () => new Promise((_, reject) => { refuse = () => reject(new Error("late")); }));
    const { id, backend } = await steeringPeers(server);
    backend.sendMessage(id, "waiting");
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "active" } });
    const stopping = backend.interruptThread(id);
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "active", status: "failed" } });
    await waitFor(() => backend.getThread(id)?.status === "error", "failure");
    refuse();
    await expect(stopping).rejects.toThrow(/late/);
    expect(backend.getQueue(id)).toMatchObject({ paused: expect.stringMatching(/continues/), items: [{ text: "waiting" }] });
    expect(server.count("turn/start")).toBe(1);
    backend.shutdown();
  });

  it("a failed start before the user item leaves the queue waiting for successful recovery", async () => {
    const server = new FakeCodexServer();
    server.handle("turn/start", () => ({ turn: { id: "a" } }));
    const t = await steeringPeers(server);
    const { id, backend } = t;
    backend.sendMessage(id, "waiting");
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "a" } });
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "a", status: "failed" } });
    await waitFor(() => t.statusOf(id) === "error", "failure");
    expect(backend.getQueue(id)).toMatchObject({ paused: expect.stringMatching(/continues/), items: [{ text: "waiting" }] });
    backend.sendMessage(id, "recover");
    await waitFor(() => server.count("turn/start") === 2, "recovery");
    const clientId = server.last("turn/start")!.clientUserMessageId;
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "b" } });
    server.notify("item/started", { threadId: "codex-thread", item: { type: "userMessage", id: "u", clientId, content: [] } });
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "b", status: "completed" } });
    await waitFor(() => server.count("turn/start") === 3, "queued turn");
    expect(backend.getQueue(id)).toMatchObject({ paused: null, items: [] });
    backend.shutdown();
  });

  it.each([true, false])("honors the queue choice when stopped during startup (pause %s)", async pauseQueue => {
    const server = new FakeCodexServer();
    let respond!: () => void;
    server.handle("turn/start", () => new Promise(resolve => { respond = () => resolve({ turn: { id: "starting" } }); }));
    const t = await steeringPeers(server);
    const { id } = t;
    const receipt = await t.steer();
    const item = t.backend.getQueue(id).items[0];
    await expect(t.backend.sendQueuedMessage(item.id, "steer")).rejects.toThrow(/stays queued/);
    const stopping = t.backend.interruptThread(id, { pauseQueue });
    respond();
    await stopping;
    await tick();
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "starting" } });
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "starting", status: "interrupted" } });
    await tick();
    const queued = JSON.parse(receipt.content[0].text);
    expect(queued.status).toBe("Queued");
    if (pauseQueue) {
      expect(server.count("turn/start")).toBe(1);
      expect(t.backend.getQueue(id)).toMatchObject({ paused: expect.any(String), items: [{ id: queued.messageId }] });
      t.backend.resumeQueue(id);
    }
    await waitFor(() => server.count("turn/start") === 2, "the waiting steer");
    expect(server.last("turn/start")).toMatchObject({ clientUserMessageId: queued.messageId });
    expect(t.backend.getQueue(id)).toMatchObject({ paused: null, items: [] });
    t.backend.shutdown();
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

it("keeps new-turn patch details and cancellation ordered while awaiting the old turn's list", async () => {
  const { runner, server, approvals } = setup();
  runner.send({ text: "go", images: [] }, "m1");
  await tick();
  const threadId = "codex-thread";
  let release!: () => void;
  server.handle("thread/backgroundTerminals/list", () => new Promise(resolve => {
    release = () => resolve({ data: [], nextCursor: null });
  }));
  server.notify("turn/started", { threadId, turn: { id: "first" } });
  server.notify("turn/completed", { threadId, turn: { id: "first", status: "completed" } });
  await tick();
  server.notify("turn/started", { threadId, turn: { id: "second" } });
  server.notify("item/started", { threadId, turnId: "second", item: { type: "fileChange", id: "p",
    changes: [{ path: "/work/tree/a.ts", kind: { type: "add" }, diff: "x\n" }] } });
  const request = () => server.request("item/fileChange/requestApproval", { threadId, turnId: "second", itemId: "p" });
  const cancelled = request();
  server.notify("serverRequest/resolved", { threadId, requestId: cancelled.id });
  const live = request();
  expect(approvals).toEqual([]);
  release();
  expect((await cancelled.answer).error).toBeDefined();
  expect((await live.answer).result).toEqual({ decision: "accept" });
  expect(approvals).toHaveLength(1);
  expect(JSON.stringify(approvals[0].input)).toContain("/work/tree/a.ts");
  await runner.stop();
});

it("interrupts a deferred turn immediately and never dispatches its queued requests", async () => {
  const { runner, server, approvals } = setup();
  runner.send({ text: "go", images: [] }, "m1");
  await tick();
  const threadId = "codex-thread";
  let release!: () => void;
  server.handle("thread/backgroundTerminals/list", () => new Promise(resolve => {
    release = () => resolve({ data: [], nextCursor: null });
  }));
  server.notify("turn/started", { threadId, turn: { id: "first" } });
  server.notify("turn/completed", { threadId, turn: { id: "first", status: "completed" } });
  await tick();
  server.notify("turn/started", { threadId, turn: { id: "second" } });
  const request = () => server.request("item/commandExecution/requestApproval", { threadId, turnId: "second", itemId: "x", command: "pwd" });
  const pending = request();
  const stop = runner.interrupt();
  expect(server.last("turn/interrupt")).toEqual({ threadId, turnId: "second" });
  expect((await pending.answer).error).toBeDefined();
  release();
  await stop;
  expect((await request().answer).error).toBeDefined();
  expect(approvals).toEqual([]);
  await runner.stop();
});

it("cancels only requests for the completed turn when multiple turns await discovery", async () => {
  const { runner, server, approvals } = setup();
  runner.send({ text: "go", images: [] }, "m1");
  await tick();
  const threadId = "codex-thread";
  let release!: () => void;
  const list = "thread/backgroundTerminals/list";
  server.handle(list, () => new Promise(resolve => { release = () => resolve({ data: [], nextCursor: null }); }));
  const start = (id: string) => server.notify("turn/started", { threadId, turn: { id } });
  const finish = (id: string) => server.notify("turn/completed", { threadId, turn: { id, status: "completed" } });
  const request = (turnId: string) => server.request("item/commandExecution/requestApproval", { threadId, turnId, itemId: turnId, command: "pwd" });
  start("a");
  finish("a");
  await tick();
  start("b");
  const stale = request("b");
  finish("b");
  start("c");
  const live = request("c");
  server.handle(list, () => ({ data: [], nextCursor: null }));
  release();
  expect((await stale.answer).error).toBeDefined();
  expect((await live.answer).result).toEqual({ decision: "accept" });
  expect(approvals.map(a => a.toolUseId)).toEqual(["c"]);
  await runner.stop();
});

it("closes only the matching native question row and omits rejected child input tools", async () => {
  const { server, runner, approvals, records } = setup({
    approve: async (_name, input) => ({ allow: true, input: { ...input, answers: { "Which?": "A" } } }),
  });
  await tick();
  server.notify("item/completed", { threadId: "codex-thread", item: { type: "subAgentActivity", kind: "started", id: "s", agentThreadId: "child" } });
  for (const threadId of ["codex-thread", "child"]) {
    await server.request("item/tool/requestUserInput", { threadId, itemId: "same", questions: [{ id: "q", question: "Which?", options: [] }] }).answer;
  }
  expect(approvals[1].agentId).toBe("codex-agent:child");
  expect(approvals[1].toolUseId).not.toBe("same");
  expect(records().filter(e => e.kind === "tool-results")).toMatchObject([
    { results: [{ toolId: "same" }] }, { agent: "codex-agent:child", results: [{ toolId: approvals[1].toolUseId }] },
  ]);
  server.notify("item/completed", { threadId: "child", item: {
    type: "dynamicToolCall", namespace: "nimis_input", tool: "ask", id: "denied",
    arguments: { questions: [{ question: "private", options: [] }] },
  } });
  expect(JSON.stringify(records())).not.toContain("private");
  await runner.stop();
});

it("keeps a child patch approval and its result separate from an identically named parent patch", async () => {
  const { server, runner, approvals, records } = setup({
    thread: { permissionMode: "auto" },
    approve: async () => ({ allow: false, message: "no" }),
  });
  await tick();
  server.notify("item/completed", { threadId: "codex-thread", item: { type: "subAgentActivity", kind: "started", id: "s", agentThreadId: "child" } });
  const patch = (path: string) => ({ type: "fileChange", id: "same", changes: [{ path, kind: { type: "add" }, diff: "x" }] });
  server.notify("item/started", { threadId: "child", item: patch("/outside") });
  server.notify("item/started", { threadId: "codex-thread", item: patch("/work/tree/a") });
  const ask = (threadId: string) => server.request("item/fileChange/requestApproval", { threadId, itemId: "same" }).answer;
  expect((await ask("codex-thread")).result).toEqual({ decision: "decline" });
  expect((await ask("child")).result).toEqual({ decision: "decline" });
  expect(approvals).toMatchObject([{ input: { changes: [{ path: "/work/tree/a" }] } }, { input: { changes: [{ path: "/outside" }] } }]);
  const id = approvals[1].toolUseId;
  expect(id).not.toBe("same");
  server.notify("item/completed", { threadId: "child", item: { ...patch("/outside"), status: "failed" } });
  expect(records()).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "reply", agent: "codex-agent:child", blocks: [expect.objectContaining({ id })] }),
    expect.objectContaining({ kind: "tool-results", agent: "codex-agent:child", results: [expect.objectContaining({ toolId: id, isError: true })] }),
  ]));
  await runner.stop();
});

it("isolates patch decisions even before a child is identified", async () => {
  const { server, runner, approvals, records } = setup({
    thread: { permissionMode: "auto" },
    approve: async () => ({ allow: false, message: "no" }),
  });
  await tick();
  const start = (threadId: string, path: string) => server.notify("item/started", {
    threadId, item: { type: "fileChange", id: "same", changes: [{ path, kind: { type: "add" }, diff: "x" }] },
  });
  start("unknown", "/outside");
  start("codex-thread", "/work/tree/a");
  const ask = (threadId: string) => server.request("item/fileChange/requestApproval", { threadId, itemId: "same" }).answer;
  expect((await ask("unknown")).result).toEqual({ decision: "decline" });
  expect(approvals[0].toolUseId).not.toBe("same");
  server.notify("item/completed", { threadId: "unknown", item: { type: "fileChange", id: "same" } });
  expect((await ask("codex-thread")).result).toEqual({ decision: "decline" });
  expect(JSON.stringify(records())).not.toContain("/outside");
  await runner.stop();
});

it("keeps child dynamic arguments in the pending decision only when approval arrives first", async () => {
  const { server, runner, approvals, records } = setup({ thread: { permissionMode: "plan" }, approve: async () => ({ allow: false, message: "no" }) });
  await tick();
  server.notify("item/completed", { threadId: "codex-thread", item: { type: "subAgentActivity", kind: "started", id: "s", agentThreadId: "child" } });
  const call = { threadId: "child", callId: "d", namespace: "nimis", tool: "send_message", arguments: { threadId: "private" } };
  expect((await server.request("item/tool/call", call).answer).result).toMatchObject({ success: false });
  server.notify("item/completed", { threadId: "child", item: { ...call, type: "dynamicToolCall", id: "d", success: false } });
  expect(approvals[0].input).toEqual(call.arguments);
  expect(JSON.stringify(records())).not.toContain("private");
  expect(records().slice(-2)).toMatchObject([{ blocks: [{ id: approvals[0].toolUseId }] }, { results: [{ toolId: approvals[0].toolUseId }] }]);
  await runner.stop();
});

it("restores only recorded children of the resumed session without replaying their launches", async () => {
  let server = new FakeCodexServer();
  const t = await makeProject({
    backend: { findAgent: () => "/opt/codex" },
    runner: (th, hooks) => new CodexRunner(th, hooks, () => server, async () => []),
  });
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "review", workspace: "local", provider: "codex" });
  await waitFor(() => !!server.last("turn/start"), "first turn");
  const parent = "codex-thread";
  const launch = (threadId: string, agentThreadId: string) => server.notify("item/completed", {
    threadId, item: { type: "subAgentActivity", id: "spawn-" + agentThreadId, kind: "started", agentThreadId },
  });
  launch(parent, "review");
  launch("review", "nested");
  launch(parent, "waiting");
  launch(parent, "finished");
  launch(parent, "late");
  server.notify("turn/completed", { threadId: "late", turn: { id: "done", status: "completed" } });
  const snapshot = (id: string) => server.notify("item/completed", {
    threadId: parent, item: { type: "collabAgentToolCall", tool: "wait", id, agentsStates: {
      finished: { status: "completed", message: "original result" },
      ...(id === "after" && { waiting: { status: "completed", message: "terminal only" }, late: { status: "completed", message: "late report" } }),
    } },
  });
  const pending = { type: "commandExecution", id: "pending", command: "echo pending" };
  for (const threadId of ["waiting", "review"]) server.notify("item/started", { threadId, item: pending });
  snapshot("before");
  const finish = async () => {
    const { threadId, clientUserMessageId } = server.last("turn/start")!;
    server.notify("item/started", { threadId, item: { type: "userMessage", id: "u", clientId: clientUserMessageId } });
    server.notify("turn/completed", { threadId, turn: { id: "x", status: "completed" } });
    await waitFor(() => t.statusOf(id) === "idle", "parent idle");
    await server.close();
  };
  await finish();
  server = new FakeCodexServer();
  t.backend.sendUserMessage(id, "again");
  await waitFor(() => !!server.last("turn/start"), "resumed");
  expect(server.last("thread/resume")?.threadId).toBe(parent);
  const report = (threadId: string, text: string) => {
    server.notify("turn/started", { threadId, turn: { id: "next" } });
    server.notify("item/completed", { threadId, item: { id: "answer", type: "agentMessage", text } });
    server.notify("turn/completed", { threadId, turn: { id: "next", status: "completed" } });
  };
  snapshot("after");
  for (const threadId of ["waiting", "review"]) server.notify("item/completed", {
    threadId, item: { ...pending, exitCode: 0, aggregatedOutput: "output-" + threadId },
  });
  server.notify("item/started", { threadId: "review", item: { ...pending, id: "fresh", command: "pwd" } });
  expect(t.backend.liveTasks()[id]?.taskIds).toContain("codex-agent:review");
  server.notify("item/started", { threadId: "nested", item: { type: "agentMessage", id: "note", phase: "commentary" } });
  expect(t.backend.liveTasks()[id]?.taskIds).toContain("codex-agent:nested");
  report("review", "second review");
  report("nested", "nested result");
  report("unknown", "private output");
  await finish();
  expect(t.results(id)).toHaveLength(2);
  const history = t.backend.getEvents(id);
  expect(JSON.stringify(history).match(/echo pending/g)).toHaveLength(2);
  expect(JSON.stringify(history)).toContain("output-waiting");
  expect(JSON.stringify(history)).toContain("output-review");
  expect(JSON.stringify(history)).toContain("terminal only");
  expect(JSON.stringify(history)).toContain("late report");
  expect(JSON.stringify(history).match(/original result/g)).toHaveLength(1);
  expect(JSON.stringify(history)).toContain("second review");
  expect(JSON.stringify(history)).toContain("nested result");
  expect(JSON.stringify(history)).not.toContain("private output");
  expect(history.filter(({ event }) => event.kind === "reply" && event.blocks.some(b => b.type === "tool" && b.name === "Agent"))).toHaveLength(5);
  t.store.updateThread(id, { sessionId: "legacy" });
  server = new FakeCodexServer({ "thread/start": () => ({ thread: { id: "replacement" } }) });
  t.backend.sendUserMessage(id, "fresh");
  await waitFor(() => !!server.last("turn/start"), "refreshed");
  expect(server.last("turn/start")?.threadId).toBe("replacement");
  report("review", "stale output");
  expect(JSON.stringify(t.backend.getEvents(id))).not.toContain("stale output");
  await finish();
  t.backend.shutdown();
});

it("keeps child activity behind its deferred launch during background command discovery", async () => {
  const { runner, server, records, approvals } = setup({
    approve: async (name, input) => name === "Bash"
      ? { allow: false, message: "Cancelled" }
      : { allow: true, input: { ...input, answers: { "Which?": "A" } } },
  });
  runner.send({ text: "go", images: [] }, "m1");
  await tick();
  const threadId = "codex-thread";
  let release!: () => void;
  server.handle("thread/backgroundTerminals/list", () => new Promise(resolve => {
    release = () => resolve({ data: [{ itemId: "same", processId: "1", command: "npm test", cwd: "/work/tree" }], nextCursor: null });
  }));
  server.notify("turn/started", { threadId, turn: { id: "first" } });
  server.notify("turn/completed", { threadId, turn: { id: "first", status: "completed" } });
  await tick();
  server.notify("turn/started", { threadId, turn: { id: "second" } });
  server.notify("item/completed", { threadId, item: { type: "subAgentActivity", kind: "started", id: "s", agentThreadId: "child" } });
  const ask = (itemId: string) => server.request("item/tool/requestUserInput", {
    threadId: "child", itemId, questions: [{ id: "q", question: "Which?", options: [] }],
  }).answer;
  await Promise.all([ask("one"), ask("two")]);
  const cancelled = server.request("item/commandExecution/requestApproval", { threadId: "child", itemId: "cancel", command: "pwd" });
  server.notify("serverRequest/resolved", { threadId: "child", requestId: cancelled.id });
  await cancelled.answer;
  expect(approvals[2].signal.aborted).toBe(true);
  expect(approvals.map(a => a.agentId)).toEqual(["external", "external", "external"]);
  server.notify("item/completed", { threadId: "child", item: { type: "commandExecution", id: "same", command: "ls", exitCode: 0, aggregatedOutput: "child output" } });
  server.notify("turn/completed", { threadId: "child", turn: { id: "c", status: "completed" } });
  release();
  await tick();
  expect(records().filter(e => e.kind === "task")).toMatchObject([
    { type: "command", toolId: "same" }, { type: "agent", change: "started" }, { change: "ended", status: "completed" },
  ]);
  expect(records().filter(e => e.kind === "tool-results")).toMatchObject([
    ...approvals.slice(0, 2).map(a => ({ agent: "codex-agent:child", results: [{ toolId: a.toolUseId, text: "Answers submitted." }] })),
    { agent: "codex-agent:child", results: [{ toolId: approvals[2].toolUseId, text: "Approval withdrawn.", isError: true }] },
    { agent: "codex-agent:child", results: [{ toolId: expect.not.stringMatching(/^same$/), text: "child output" }] },
  ]);
  await runner.stop();
});

it("shows child permissions and withdrawals without extending approval lifetime past parent completion", async () => {
  const { runner, server, records, approvals } = setup({
    approve: async (name, input, signal) => name === "RequestPermissions" ? { allow: true, input } :
      new Promise<ApprovalDecision>(resolve => signal.addEventListener("abort", () => resolve({ allow: false, message: "Cancelled." }))),
  });
  runner.send({ text: "go", images: [] }, "m1");
  await tick();
  const threadId = "codex-thread";
  server.notify("turn/started", { threadId, turn: { id: "parent" } });
  server.notify("item/completed", { threadId, item: { type: "subAgentActivity", kind: "started", id: "s", agentThreadId: "child" } });
  await server.request("item/permissions/requestApproval", { threadId: "child", itemId: "perm", permissions: { network: { enabled: true } } }).answer;
  const command = server.request("item/commandExecution/requestApproval", { threadId: "child", itemId: "cmd", command: "ls" });
  const question = server.request("item/tool/requestUserInput", { threadId: "child", itemId: "q", questions: [{ id: "q", question: "Which?", options: [] }] });
  await tick();
  expect(approvals[0].userOnly).toBe(true);
  server.notify("turn/completed", { threadId, turn: { id: "parent", status: "completed" } });
  expect((await command.answer).result).toEqual({ decision: "decline" });
  expect((await question.answer).result).toEqual({ answers: { q: { answers: [] } } });
  expect(records().filter(e => e.kind === "tool-results")).toMatchObject(approvals.map((a, i) => ({
    agent: "codex-agent:child", results: [{ toolId: a.toolUseId, isError: i !== 0, text: i ? "Approval withdrawn." : "Permissions approved." }],
  })));
  await runner.stop();
});

it("does not reuse a delegated reviewer's origin while a follow-up is queued behind terminal discovery", async () => {
  const { runner, server, approvals } = setup();
  runner.send({ text: "go", images: [] }, "m1");
  await tick();
  const threadId = "codex-thread";
  let release!: () => void;
  server.handle("thread/backgroundTerminals/list", () => new Promise(resolve => {
    release = () => resolve({ data: [], nextCursor: null });
  }));
  server.notify("turn/started", { threadId, turn: { id: "first" } });
  for (const [owner, child] of [[threadId, "review"], ["review", "nested"]]) {
    server.notify("item/completed", { threadId: owner, item: { type: "subAgentActivity", kind: "started", id: child, agentThreadId: child } });
  }
  const ask = (id: string) => Promise.all(["review", "nested"].map(child =>
    server.request("item/tool/requestUserInput", { threadId: child, itemId: id, questions: [{ id: "q", question: "Which?", options: [] }] }).answer));
  await ask("before");
  server.notify("turn/completed", { threadId, turn: { id: "first", status: "completed" } });
  await tick();
  server.notify("turn/started", { threadId, turn: { id: "second" } });
  server.notify("item/completed", { threadId, item: { type: "collabAgentToolCall", tool: "followupTask",
    status: "completed", receiverThreadIds: ["review"], id: "again", prompt: "private" } });
  await ask("during");
  release();
  await tick();
  await ask("after");
  expect(approvals.map(a => a.agentId)).toEqual(["codex-agent:review", "codex-agent:nested", "external", "external", "external", "external"]);
  await runner.stop();
});

it("checks schedule destinations before Codex normalizes create and update arguments", async () => {
  const t = await makeProject({ backend: { scheduleTimer: false } });
  const owner = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "auto" });
  const assistant = await t.backend.createAssistant({ permissionMode: "auto" });
  const { runner, server, approvals } = setup({ thread: { permissionMode: "bypassPermissions" }, nimis: nimisMcp(t.backend, owner.id) });
  server.handle("turn/start", () => ({ turn: { id: "current" } }));
  runner.send({ text: "schedule", images: [] }, "msg");
  await tick();
  const call = (tool: string, args: object) => server.request("item/tool/call", { threadId: "codex-thread", turnId: "current",
    namespace: "nimis", tool, callId: crypto.randomUUID(), arguments: args }).answer;
  const task = { name: "Daily", projectId: t.project.id, prompt: "Report", when: { kind: "cron", cron: "@daily" }, threadId: null, workspace: "local" };
  const destination = { primaryId: assistant.id, delivery: "assistant", condition: "ready" };
  const input = { ...task, model: "claude-haiku-5-5", effort: "low", permissionMode: "auto" };
  const create = { requestId: "once", input };
  expect(await call("create_schedule", { ...create, ...destination })).toMatchObject({ result: { success: false } });
  expect(t.backend.listSchedules()).toEqual([]);
  expect(await call("create_schedule", { ...create, confirm: true })).toMatchObject({ result: { success: true } });
  const [saved] = t.backend.listSchedules();
  const revision = { id: saved.id, expectedUpdatedAt: saved.updatedAt };
  expect(await call("update_schedule", { ...revision, ...destination, input: { ...input, prompt: "changed" } })).toMatchObject({ result: { success: false } });
  expect(t.backend.listSchedules()).toEqual([saved]);
  expect(await call("create_schedule", { requestId: "two", input: { ...task, ...destination } })).toMatchObject({ result: { success: true } });
  expect(t.backend.listSchedules().find(s => s.route)?.route?.primaryId).toBe(assistant.id);
  expect(approvals).toEqual([]);
  await runner.stop();
  t.backend.shutdown();
});
