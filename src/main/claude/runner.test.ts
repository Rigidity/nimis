import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeProject, readAfterExit, waitFor } from "../../test/helpers";
import { ASSISTANT_INSTRUCTIONS } from "../assistant";
import { questionGuidance } from "@shared/questionGuidance";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { Thread } from "@shared/types";
import { type AccountLogin, identityOf } from "../accounts";
import type { NimisMcp } from "../mcp";
import { accountSettings } from "./account";
import { ASSISTANT_DASHBOARD, ASSISTANT_ROUTING, DASHBOARD_NOTES, DESKTOP_GUIDANCE, INTERFACE_NOTES, REPORT_NOTES, type RunnerHooks } from "../runner";
import type { StderrTail } from "./runner";

// ClaudeRunner is the only code that hands a thread's settings to Claude Code, so pin what it
// passes to the SDK. A stand-in session records the options and the calls it gets.
const session = vi.hoisted(() => ({
  options: undefined as Record<string, unknown> | undefined,
  prompt: undefined as AsyncIterable<unknown> | undefined,
  /** Replaces the session's output: what it does before it ends (or throws). */
  run: undefined as ((options: Record<string, unknown>) => Promise<void>) | undefined,
  /** Replaces the session's output with these messages, as they come. */
  output: undefined as AsyncIterable<unknown> | undefined,
  interrupt: vi.fn(async (_options?: { cancelQueued: boolean }) => {}),
  setPermissionMode: vi.fn(async (): Promise<{ mode: string } | undefined> => ({ mode: "auto" })),
  applyFlagSettings: vi.fn(async () => {}),
  stopTask: vi.fn(async () => {}),
  backgroundTasks: vi.fn(async () => true),
  accountInfo: vi.fn(async (): Promise<Record<string, unknown>> => ({})),
}));

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>()),
  query: ({ options, prompt }: { options: Record<string, unknown>; prompt: AsyncIterable<unknown> }) => {
    session.prompt = prompt;
    session.options = options;
    let close!: () => void;
    const closed = new Promise<void>((resolve) => (close = resolve));
    return {
      async *[Symbol.asyncIterator]() {
        if (session.output) yield* session.output;
        else if (session.run) await session.run(options);
        else await closed;
      },
      supportedCommands: async () => [
        { name: "permissions", builtin: true },
        { name: "inspect", description: "Inspect a change", argumentHint: "<number>" },
      ],
      interrupt: session.interrupt,
      setPermissionMode: session.setPermissionMode,
      applyFlagSettings: session.applyFlagSettings,
      stopTask: session.stopTask,
      backgroundTasks: session.backgroundTasks,
      accountInfo: session.accountInfo,
      getHooksListing: async () => ({ hooks: [], policy: {} }),
      listPermissionRules: async () => ({ state: { rules: [], originalCwd: "/repo/worktree" } }),
      getSettings: async () => ({ applied: { outsideFileToolReadsBlocked: false } }),
      readFile: async (path: string) => (options.permissionMode === "dontAsk" ? { contents: "outside", encoding: "base64" } : path === "/repo/in.png" ? { contents: "inside", encoding: "base64" } : null),
      close,
    };
  },
}));

// The test setup file already loaded the backend (and the real SDK) through the test helpers.
vi.resetModules();
const { safetyCheckOf, mayHideCheck, ClaudeRunner } = await import("./runner");

const thread: Thread = {
  id: "t",
  projectId: "p",
  title: "t",
  titleSource: "user",
  titledAtTurn: 0,
  status: "idle",
  workspace: "local",
  cwd: "/tmp",
  links: [],
  worktreePath: null,
  branch: null,
  sessionId: null,
  provider: "claude",
  model: "claude-opus-5-5",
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

it("allows ordinary Plan results through canUseTool but keeps explicit asks and helpers separate", async () => {
  let hooks!: RunnerHooks;
  const t = await makeProject({ runner: (th, h) => {
    hooks = h;
    return new ClaudeRunner(th, hooks);
  } });
  onTestFinished(() => t.backend.shutdown());
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "review", workspace: "local", permissionMode: "plan" });
  await waitFor(() => !!hooks, "Claude session");
  expect(session.options!.permissionMode).toBe("plan");
  const canUse = session.options!.canUseTool as (name: string, input: unknown, options: Record<string, unknown>) => Promise<unknown>;
  const outcome = { title: "Report", text: "Use CSV.", choices: ["Add export"] };
  const request = (options: object) => canUse("mcp__nimis__share_outcome", outcome,
    { signal: new AbortController().signal, toolUseID: "result", mcpServer: { name: "nimis", source: "sdk" }, ...options });
  expect(await request({ decisionReasonType: "mode" })).toEqual({ behavior: "allow", updatedInput: outcome });
  expect(t.backend.pendingApprovals()).toEqual([]);
  expect((await hooks.nimis.call("share_outcome", outcome)).isError).toBeFalsy();
  expect(t.store.dashboard.open({ threadId: id })).toMatchObject([{ body: { kind: "outcome", ...outcome } }]);
  for (const details of [{ decisionReasonType: "hook" }, { decisionReasonType: "rule" }, { askRuleSource: "userSettings" },
    { matchedAskRule: { source: "policySettings" } }, { decisionReasonType: "safetyCheck" },
    { decisionReasonType: "safetyCheck", decisionReasonCode: "unknown" }, { toolWarning: "Check this" },
    { requiresUserInteraction: true }, { agentID: "child" }, { mcpServer: undefined },
    { mcpServer: { name: "nimis", source: "plugin" } }, { mcpServer: { name: "other", source: "sdk" } }]) {
    const pending = request(details);
    const [card] = t.backend.pendingApprovals();
    expect(card?.toolName, JSON.stringify(details)).toBe("mcp__nimis__share_outcome");
    t.backend.resolveApproval(card.id, false);
    expect(await pending).toMatchObject({ behavior: "deny" });
  }
});

it("reads files outside its folders only while the session says it's in bypass", async () => {
  let say!: (mode: string) => void;
  const heard = vi.fn();
  let plugins: { path: string }[] = [];
  session.output = (async function* () {
    for (let mode; mode !== "over"; ) {
      mode = await new Promise<string>((resolve) => (say = resolve));
      // It says so in passing when its agent enters Plan.
      yield mode === "plan" ? { type: "system", subtype: "status", permissionMode: mode } : { type: "system", subtype: "init", permissionMode: mode, plugins };
    }
  })();
  onTestFinished(() => void (session.output = undefined));
  const nimis: NimisMcp = { server: () => ({ name: "nimis", instructions: "", tools: [] }), call: async () => ({ content: [] }) };
  const account: AccountLogin = { key: "claude:work", provider: "claude", label: "Work", home: "/accounts/claude-work", identity: identityOf("me@example.com", null) };
  session.accountInfo.mockResolvedValue({ email: "me@example.com", subscriptionType: "max", tokenSource: "claude.ai", apiProvider: "firstParty" });
  const tracked: number[] = [];
  const runner = new ClaudeRunner(thread, { onEvent: heard, onExit: () => {}, requestApproval: vi.fn(), nimis, account, env: { NIMIS_TEST: "kept" }, track: (c) => tracked.push(c.pid!) });
  const live = session.options;
  const prompted = (more = {}) => (live!.hooks as { UserPromptSubmit: { hooks: ((input: unknown) => Promise<unknown>)[] }[] }).UserPromptSubmit[0].hooks[0]({ hook_event_name: "UserPromptSubmit", ...more });
  const read = () => runner.readFile("/out/a.png", 9);
  expect(await read()).toBeNull();
  // Not even in its own folder before it has said which plugins it has.
  expect(await runner.readFile("/repo/in.png", 9)).toBeNull();
  await vi.waitFor(() => expect(say).toBeTypeOf("function"));
  say("bypassPermissions");
  await vi.waitFor(() => expect(runner["said"]).toMatchObject({ mode: "bypassPermissions", codedHooks: false }));
  // Nor before it has said whether it runs as an agent of its own, or if it does.
  expect(await read()).toBeNull();
  await prompted({ agent_type: "guard" });
  expect(await read()).toBeNull();
  await prompted();
  expect(await read()).toBe("outside");
  // A helper it starts doesn't count.
  await prompted({ agent_id: "helper", agent_type: "Explore" });
  expect(await read()).toBe("outside");
  expect(session.options).toMatchObject({ cwd: "/repo/worktree", additionalDirectories: ["/"], permissionMode: "dontAsk", settings: accountSettings(account), spawnClaudeCodeProcess: expect.any(Function) });
  // The helper is signed in as the thread is.
  const child = (session.options!.spawnClaudeCodeProcess as (o: unknown) => ChildProcess)({ command: process.execPath, args: ["-e", "console.log(process.env.CLAUDE_CONFIG_DIR, process.env.NIMIS_TEST)"], cwd: tmpdir(), env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: "/existing" }, signal: new AbortController().signal });
  let out = "";
  child.stdout!.on("data", (chunk) => (out += chunk));
  await new Promise((exited) => child.once("close", exited));
  expect(out.trim()).toBe("/accounts/claude-work kept");
  // And stopped with Nimis, as its sessions are.
  expect(tracked).toEqual([child.pid]);
  expect(await runner.readFile("/repo/in.png", 9)).toBe("inside");
  // Not while a change is on its way, nor after one it didn't confirm or that left bypass.
  session.options = live;
  let answer!: (set: { mode: string } | undefined) => void;
  session.setPermissionMode.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  const changing = runner.setPermissionMode("bypassPermissions");
  expect(await read()).toBeNull();
  answer(undefined);
  await changing;
  expect(await read()).toBeNull();
  await runner.setPermissionMode("bypassPermissions");
  expect(await read()).toBeNull();
  expect(session.options).toBe(live);
  session.setPermissionMode.mockResolvedValueOnce({ mode: "bypassPermissions" });
  await runner.setPermissionMode("bypassPermissions");
  expect(await read()).toBe("outside");
  // Nor once the session says it left by itself.
  say("plan");
  await vi.waitFor(async () => expect(await read()).toBeNull());
  // Nor in its own folder once it has a plugin whose hooks can't be seen.
  const dir = mkdtempSync(join(tmpdir(), "nimis-plugin-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "hooks"));
  writeFileSync(join(dir, "hooks", "hooks.json"), '{"modules":["./mod.ts"]}');
  plugins = [{ path: dir }];
  say("auto");
  await vi.waitFor(async () => expect(await runner.readFile("/repo/in.png", 9)).toBeNull());
  // Which the session keeps even if the plugin is changed or gone since.
  rmSync(dir, { recursive: true });
  plugins = [];
  say("bypassPermissions");
  await vi.waitFor(() => expect(runner["said"].mode).toBe("bypassPermissions"));
  expect(await runner.readFile("/repo/in.png", 9)).toBeNull();
  say("over");
  await runner.stop();
});

describe("on an added account", () => {
  const account: AccountLogin = { key: "claude:work", provider: "claude", label: "Work", home: "/accounts/claude-work", identity: identityOf("me@example.com", null) };
  const start = (hooks: Partial<RunnerHooks> = {}) => {
    const onExit = vi.fn();
    const nimis: NimisMcp = { server: () => ({ name: "nimis", instructions: "", tools: [] }), call: async () => ({ content: [] }) };
    const runner = new ClaudeRunner(thread, { onEvent: () => {}, onExit, requestApproval: vi.fn(), nimis, account, ...hooks });
    onTestFinished(() => runner.stop());
    runner.send({ text: "Water the ferns", images: [] }, "m");
    /** What the session is sent next, or "nothing" after a moment. */
    const next = session.prompt![Symbol.asyncIterator]().next();
    const sent = () => Promise.race([next.then(({ value }) => (value as { message: { content: unknown } }).message.content), new Promise((resolve) => setTimeout(() => resolve("nothing"), 20))]);
    return { onExit, sent };
  };

  it("sends nothing until the session says it's signed in as that account", async () => {
    let answer!: (info: Record<string, unknown>) => void;
    session.accountInfo.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const { sent, onExit } = start();
    expect(await sent()).toBe("nothing");
    answer({ email: "me@example.com", subscriptionType: "max", tokenSource: "claude.ai", apiProvider: "firstParty" });
    await vi.waitFor(async () => expect(JSON.stringify(await sent())).toContain("Water the ferns"));
    expect(onExit).not.toHaveBeenCalled();
  });

  it.each([
    ["someone else", { email: "you@example.com", subscriptionType: "max", apiProvider: "firstParty" }, /\(Work\): Someone else is signed in now/],
    ["an API key, which may be the project's", { email: "me@example.com", subscriptionType: "max", apiProvider: "firstParty", apiKeySource: "apiKeyHelper" }, /billed to the key.*This project's settings/],
  ])("ends the session unsent when it's %s", async (who, info, why) => {
    session.accountInfo.mockResolvedValueOnce(info);
    const refused = vi.fn();
    const { sent, onExit } = start({ account: { ...account, refused } });
    await vi.waitFor(() => expect(onExit).toHaveBeenCalled());
    expect(onExit.mock.calls).toEqual([[expect.objectContaining({ message: expect.stringMatching(why) })]]);
    expect(await sent()).toBe("nothing");
    // Only the first says something about the account, whose other work then stops.
    expect(refused).toHaveBeenCalledTimes(who === "someone else" ? 1 : 0);
  });

  it("points Claude Code at its folder, whatever else the environment adds", async () => {
    session.accountInfo.mockReturnValueOnce(new Promise(() => {}));
    start({ env: { CLAUDE_CONFIG_DIR: "/elsewhere", CARGO_BUILD_JOBS: "3" } });
    const spawn = session.options!.spawnClaudeCodeProcess as (options: Record<string, unknown>) => ChildProcess;
    const child = spawn({ command: process.execPath, args: ["-e", "console.log(process.env.CLAUDE_CONFIG_DIR, process.env.CARGO_BUILD_JOBS)"], cwd: tmpdir(), env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: "/existing" }, signal: new AbortController().signal });
    let out = "";
    child.stdout!.on("data", (chunk) => (out += chunk));
    await new Promise((exited) => child.once("close", exited));
    expect(out.trim()).toBe("/accounts/claude-work 3");
    // Neither the account's settings nor a repository's can send its sign-in to another server, replace it with a header or read it from another folder.
    expect(session.options!.settings).toEqual(accountSettings({ home: "/accounts/claude-work" }));
  });

  it("says what Claude Code did when it quits before it answers", async () => {
    let quit!: (err: Error) => void;
    session.accountInfo.mockReturnValueOnce(new Promise((_, reject) => (quit = reject)));
    const { onExit } = start();
    const spawn = session.options!.spawnClaudeCodeProcess as (options: Record<string, unknown>) => ChildProcess;
    const child = spawn({ command: process.execPath, args: ["-e", "console.error('bad flag'); process.exit(2)"], cwd: tmpdir(), env: { PATH: process.env.PATH }, signal: new AbortController().signal });
    await new Promise((exited) => child.once("exit", exited));
    quit(new Error("Claude Code process exited with code 2"));
    await vi.waitFor(() => expect(onExit).toHaveBeenCalledWith(expect.objectContaining({ message: "Claude Code process exited with code 2. stderr: bad flag" })));
  });

  it("isn't asked on the existing sign-in", async () => {
    session.accountInfo.mockClear();
    const { sent } = start({ account: undefined });
    expect(JSON.stringify(await sent())).toContain("Water the ferns");
    expect(session.accountInfo).not.toHaveBeenCalled();
    expect(session.options).not.toHaveProperty("settings");
  });
});

it("adds what nimis has to tell the agent to its next tool result, failed or not", async () => {
  const nimis: NimisMcp = { server: () => ({ name: "nimis", instructions: "", tools: [] }), call: async () => ({ content: [] }) };
  const note = vi.fn((agentId?: string): string | undefined => `for ${agentId ?? "main"}`);
  const runner = new ClaudeRunner(thread, { onEvent: () => {}, onExit: () => {}, requestApproval: vi.fn(), nimis, note });
  onTestFinished(() => runner.stop());
  const hooks = session.options!.hooks as Record<string, { matcher?: string; hooks: ((input: unknown) => Promise<unknown>)[] }[]>;
  for (const hook_event_name of ["PostToolUse", "PostToolUseFailure"]) {
    const [{ matcher, hooks: [after] }] = hooks[hook_event_name];
    expect(matcher).toBeUndefined();
    const added = (additionalContext: string) => ({ hookSpecificOutput: { hookEventName: hook_event_name, additionalContext } });
    expect(await after({ hook_event_name, tool_name: "Read" })).toEqual(added("for main"));
    expect(await after({ hook_event_name, tool_name: "Bash", agent_id: "sub" })).toEqual(added("for sub"));
    note.mockReturnValueOnce(undefined);
    expect(await after({ hook_event_name, tool_name: "Bash" })).toEqual({});
  }
  // Which call returned, how long it took, and whether its command goes on in the background.
  const [{ hooks: [after] }] = hooks.PostToolUse;
  note.mockClear();
  const call = { hook_event_name: "PostToolUse", tool_use_id: "call" };
  await after({ ...call, tool_name: "Bash", tool_response: { stdout: "" }, duration_ms: 6000 });
  await after({ ...call, tool_name: "Bash", tool_response: { stdout: "", backgroundTaskId: "b1" } });
  await after({ ...call, tool_name: "Monitor", tool_response: {} });
  await hooks.PostToolUseFailure[0].hooks[0]({ ...call, hook_event_name: "PostToolUseFailure", tool_name: "Bash", error: "Exit code 1", duration_ms: 7000 });
  const ended = (more: object) => [undefined, { id: "call", background: false, ...more }];
  expect(note.mock.calls).toEqual([ended({ ms: 6000 }), ended({ background: true }), ended({}), ended({ ms: 7000 })]);
});

describe("whether an idle Claude Code session can be closed", () => {
  const nimis: NimisMcp = { server: () => ({ name: "nimis", instructions: "", tools: [] }), call: async () => ({ content: [] }) };
  const start = () => {
    const runner = new ClaudeRunner(thread, { onEvent: () => {}, onExit: () => {}, requestApproval: vi.fn(), nimis });
    onTestFinished(() => runner.stop());
    const { Stop } = session.options!.hooks as { Stop: { hooks: ((input: unknown) => Promise<unknown>)[] }[] };
    const turnEnds = (left: object) => Stop[0].hooks[0]({ hook_event_name: "Stop", stop_hook_active: false, ...left });
    return { runner, turnEnds };
  };
  const task = { id: "b", type: "shell", status: "running", description: "npm run dev" };
  const wakeup = { id: "c", schedule: "35 0 24 12 *", recurring: false, prompt: "check in" };

  it("says so only once a turn ended with no background work or wakeup left", async () => {
    const { runner, turnEnds } = start();
    expect(runner.canClose).toBe(false);
    runner.send({ text: "hi", images: [] }, "m1");
    expect(await turnEnds({ background_tasks: [], session_crons: [] })).toEqual({});
    expect(runner.canClose).toBe(true);
    for (const left of [{ background_tasks: [task], session_crons: [] }, { background_tasks: [], session_crons: [wakeup] }, { background_tasks: [] }, {}]) {
      await turnEnds(left);
      expect(runner.canClose).toBe(false);
    }
  });

  it("doesn't rely on an earlier turn once another has started or been interrupted", async () => {
    const { runner, turnEnds } = start();
    const none = { background_tasks: [], session_crons: [] };
    await turnEnds(none);
    runner.send({ text: "hi", images: [] }, "m1");
    expect(runner.canClose).toBe(false);
    await turnEnds(none);
    await runner.interrupt();
    expect(runner.canClose).toBe(false);
  });
});

describe("interrupting Claude Code", () => {
  const input = { text: "hi", images: [] };
  const start = () => {
    session.interrupt.mockClear();
    const nimis: NimisMcp = { server: () => ({ name: "nimis", instructions: "", tools: [] }), call: async () => ({ content: [] }) };
    let controller!: ReadableStreamDefaultController<unknown>;
    const output = new ReadableStream<unknown>({ start: (c) => void (controller = c) });
    session.output = output as unknown as AsyncIterable<unknown>;
    const runner = new ClaudeRunner(thread, { onEvent: () => {}, onExit: () => {}, requestApproval: vi.fn(), nimis });
    session.output = undefined;
    const report = async (command_uuid: string, state: string) => {
      controller.enqueue({ type: "command_lifecycle", command_uuid, state });
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    return { runner, report, controller, calls: () => session.interrupt.mock.calls.map(([options]) => options), end: async () => { controller.close(); await runner.stop(); } };
  };

  it("only exposes previews for the command that actually started the turn", async () => {
    const { runner, report, controller, end } = start();
    runner.send(input, "message");
    await report("notice", "started");
    await report("message", "queued");
    expect(runner.previewInput).toBeNull();
    controller.enqueue({ type: "result", subtype: "success", user_message_uuids: [] });
    await report("message", "started");
    expect(runner.previewInput).toBe("message");
    runner.send(input, "steer", "next");
    await report("steer", "started");
    expect(runner.previewInput).toBe("message");
    controller.enqueue({ type: "result", subtype: "success", user_message_uuids: ["message", "steer"] });
    await report("message", "completed");
    expect(runner.previewInput).toBeNull();
    await end();
  });

  it("empties its queue on Stop, but not to send another message first", async () => {
    const { runner, report, calls, end } = start();
    runner.send(input, "m1");
    await report("m1", "queued");
    await runner.interrupt();
    await runner.interrupt({ keepUnread: true });
    expect(calls()).toEqual([{ cancelQueued: true }, { cancelQueued: false }]);
    await end();
  });

  it("interrupts again once a message it overtook arrives, and only then", async () => {
    const { runner, report, calls, end } = start();
    runner.send(input, "m1");
    await runner.interrupt();
    await report("m1", "queued");
    await report("m1", "started");
    runner.send(input, "m2");
    await report("m2", "queued");
    expect(calls()).toEqual([{ cancelQueued: true }, { cancelQueued: true }]);
    await end();
  });

  it("leaves a steered message on its way alone when another is to go first", async () => {
    const { runner, report, calls, end } = start();
    runner.send(input, "m1");
    await report("m1", "queued");
    runner.send(input, "m2", "next");
    await runner.interrupt({ keepUnread: true });
    await report("m2", "queued");
    expect(calls()).toEqual([{ cancelQueued: false }]);
    await end();
  });
});

describe("ClaudeRunner", () => {
  it.each([true, false])("asks for suggested replies only when told to (%s)", async suggestReplies => {
    const nimis: NimisMcp = { server: () => ({ name: "nimis", instructions: "", tools: [] }), call: async () => ({ content: [] }) };
    const runner = new ClaudeRunner(thread, { onEvent: () => {}, requestApproval: vi.fn(), onExit: () => {}, nimis, suggestReplies });
    expect(session.options!.promptSuggestions).toBe(suggestReplies);
    await runner.stop();
  });

  it.each(["auto", "bypassPermissions"] as const)("blocks sub-agents from turn-bound changes before approval in %s", async permissionMode => {
    const nimis: NimisMcp = { server: () => ({ name: "nimis", instructions: "", tools: [] }), call: async () => ({ content: [] }) };
    const requestApproval = vi.fn();
    const runner = new ClaudeRunner({ ...thread, permissionMode, sessionId: "resumed" }, {
      onEvent: () => {}, requestApproval, onExit: () => {}, nimis,
    });
    const hooks = session.options!.hooks as { PreToolUse: { matcher: string; hooks: ((input: unknown) => Promise<unknown>)[] }[] };
    const [guard] = hooks.PreToolUse;
    const matcher = new RegExp(guard.matcher);
    const parent = { hook_event_name: "PreToolUse", agent_type: "general-purpose" };
    const task = { name: "Daily", projectId: "project", prompt: "Report", when: { kind: "cron", cron: "@daily" }, threadId: null, workspace: "local" };
    const destination = { primaryId: "target", delivery: "assistant", condition: "ready" };
    const input = { ...task, model: "claude-haiku-5-5", effort: "low", permissionMode: "auto" };
    for (const tool_name of ["mcp__nimis__create_schedule", "mcp__nimis__update_schedule"]) {
      expect(matcher.test(tool_name)).toBe(true);
      const meta = tool_name.endsWith("create_schedule") ? { requestId: "once" } : { id: "one", expectedUpdatedAt: 123 };
      for (const agent_id of [undefined, "child"]) {
        const check = (args: object) => guard.hooks[0]({ ...parent, agent_id, tool_name, tool_input: { ...meta, ...args } });
        expect(await check({ input, ...destination })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
        expect(await check({ input, confirm: true })).toEqual({});
        expect(await check({ input: { ...task, ...destination } })).toEqual({});
      }
    }
    // change_settings is checked whole before the SDK can drop a setting it doesn't list, like the usage stop.
    expect(matcher.test("mcp__nimis__change_settings")).toBe(true);
    for (const agent_id of [undefined, "child"]) {
      const settings = (tool_input: object) => guard.hooks[0]({ ...parent, agent_id, tool_name: "mcp__nimis__change_settings", tool_input });
      expect(await settings({ usageStopPercent: 50, userRequested: true })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      expect(await settings({ suggestReplies: "all", userRequested: true })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      expect(await settings({ wakeAlarms: true, userRequested: true })).toEqual({});
    }
    // And so is change_theme, which holds nothing but the colors, name and image it lists.
    expect(matcher.test("mcp__nimis__change_theme")).toBe(true);
    for (const agent_id of [undefined, "child"]) {
      const theme = (tool_input: object) => guard.hooks[0]({ ...parent, agent_id, tool_name: "mcp__nimis__change_theme", tool_input });
      expect(await theme({ action: "apply", theme: "dark", css: "body{}", userRequested: true })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      expect(await theme({ action: "apply", theme: "dark", userRequested: true })).toEqual({});
    }
    const ask = (tool_input: object, agent_id?: string) => guard.hooks[0]({ ...parent, tool_name: "mcp__nimis__ask_user", agent_id, tool_input });
    expect(matcher.test("mcp__nimis__ask_user")).toBe(true);
    const image = { source: "attachment", number: 1, alt: "Ship" };
    for (const illustrated of [{ image }, { options: [{}, { image }] }]) {
      expect(await ask(illustrated, "child")).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("Give images by path instead.") } });
      expect(await ask(illustrated)).toEqual({});
    }
    expect(await ask({ options: [{}] }, "child")).toEqual({});
    // A path doesn't count the main agent's turn, so a helper can give one.
    const byPath = { path: "/tmp/plan.png", alt: "Ship" };
    expect(await ask({ image: byPath, options: [{ image: byPath }, { image: null }] }, "child")).toEqual({});
    const preview = { ...parent, tool_name: "mcp__nimis__share_outcome", tool_input: { image, experience: { kind: "demo" } } };
    expect(await guard.hooks[0](preview)).toEqual({});
    expect(await guard.hooks[0]({ ...preview, agent_id: "child" })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(await guard.hooks[0]({ ...preview, agent_id: "child", tool_input: { image: byPath, experience: { kind: "demo" } } })).toEqual({});
    // What agents put on the dashboard names no other thread.
    for (const [name, tool_input] of [["mark_ready", { pr: "#1", notReady: "x" }], ["share_outcome", { title: "x", text: "x", choices: ["Add export"] }], ["suggest_work", { project: "p", title: "x", why: "x", prompt: "x" }]] as const) {
      const tool_name = "mcp__nimis__" + name;
      expect(matcher.test(tool_name)).toBe(true);
      expect(await guard.hooks[0]({ ...parent, tool_name, tool_input })).toEqual({});
      expect(await guard.hooks[0]({ ...parent, tool_name, tool_input: { ...tool_input, threadId: "t" } })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    }
    for (const name of ["edit_checklist", "ask_user", "close_item", "rename_thread", "unwatch_thread"]) {
      const tool_name = "mcp__nimis__" + name;
      expect(matcher.test(tool_name)).toBe(true);
      expect(await guard.hooks[0]({ ...parent, tool_name, tool_input: { device: "elsewhere" } }))
        .toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    }
    const proposal = { primaryId: "target", change: { action: "instructions", text: "Draft" } };
    expect(await guard.hooks[0]({ ...parent, tool_name: "mcp__nimis__propose_assistant_settings",
      tool_input: { ...proposal, browserProfile: "alternate" } })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    for (const tool_name of ["mcp__nimis__manage_desktop_work", "mcp__nimis__propose_assistant_settings", "mcp__nimis__snooze_thread", "mcp__nimis__unsnooze_thread"]) {
      expect(matcher.test(tool_name)).toBe(true);
      const tool_input = tool_name === "mcp__nimis__propose_assistant_settings" ? proposal : {};
      expect(await guard.hooks[0]({ ...parent, tool_name, tool_input })).toEqual({});
      expect(await guard.hooks[0]({ ...parent, tool_name, tool_input, agent_id: "child" })).toMatchObject({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" },
      });
    }
    for (const name of ["manage_project", "manage_thread"]) {
      const tool_name = "mcp__nimis__" + name;
      expect(matcher.test(tool_name)).toBe(true);
      const tool_input = name === "manage_project"
        ? { projectId: "p", change: { action: "remove" }, userRequested: true }
        : { threadId: "t", change: { action: "delete", removeWorktree: false }, userRequested: true };
      expect(await guard.hooks[0]({ ...parent, tool_name, tool_input })).toEqual({});
      for (const extra of [{ agent_id: "child" }, { tool_input: { ...tool_input, keepThreads: true } }]) {
        expect(await guard.hooks[0]({ ...parent, tool_name, tool_input, ...extra }))
          .toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      }
    }
    const interrupt = { ...parent, tool_name: "mcp__nimis__interrupt_thread" };
    expect(matcher.test(interrupt.tool_name)).toBe(true);
    const stop = { threadId: "worker", pauseQueue: false };
    expect(await guard.hooks[0]({ ...interrupt, tool_input: stop })).toEqual({});
    expect(await guard.hooks[0]({ ...interrupt, tool_input: { ...stop, pause: true } }))
      .toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    const child = { ...parent, tool_name: "mcp__nimis__send_message", agent_id: "child" };
    expect(matcher.test(child.tool_name)).toBe(true);
    for (const tool_name of ["mcp__nimis__send_message", "mcp__nimis__create_thread"]) {
      expect(matcher.test(tool_name)).toBe(true);
      expect(await guard.hooks[0]({ ...child, tool_name, tool_input: { overrideUsageStop: true } }))
        .toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    }
    expect(matcher.test("mcp__nimis__add_project")).toBe(true);
    const adding = (tool_input: object) => guard.hooks[0]({ ...child, tool_name: "mcp__nimis__add_project", tool_input });
    expect(await adding({ path: "~/code/app" })).toEqual({});
    for (const source of [{ repo: "acme/app" }, { path: "~/code/app", device: "Mac" }])
      expect(await adding({ ...source, userRequested: true })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    for (const name of ["notify_user", "complete_worker", "watch_thread"]) {
      const tool_name = "mcp__nimis__" + name;
      const tool_input = name === "watch_thread" ? { followPr: "owner/repo#1" } : { userRequested: true };
      expect(matcher.test(tool_name)).toBe(true);
      expect(await guard.hooks[0]({ ...child, tool_name, tool_input }))
        .toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    }
    expect(await guard.hooks[0]({ ...child, tool_input: { text: "ordinary" } })).toEqual({});
    for (const delivery of ["steer", "idleOnly"]) {
      expect(await guard.hooks[0]({ ...child, tool_input: { delivery } })).toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny" },
      });
    }
    for (const other of ["mcp__nimis__get_thread", "mcp__nimis__end_work_mode", "mcp__nimis__grant_work_mode"]) expect(matcher.test(other)).toBe(false);
    expect(requestApproval).not.toHaveBeenCalled();
    await runner.stop();
  });

  it("offers custom commands without CLI controls and delivers arguments intact", async () => {
    const nimis: NimisMcp = { server: () => ({ name: "nimis", instructions: "", tools: [] }), call: async () => ({ content: [] }) };
    const runner = new ClaudeRunner(thread, { onEvent: () => {}, requestApproval: vi.fn(), onExit: () => {}, nimis });
    expect(await runner.composerCommands()).toEqual([{ name: "inspect", description: "Inspect a change", argumentHint: "<number>" }]);
    runner.send({ text: "/inspect 42", images: [], fromUser: true }, "user");
    expect((await session.prompt![Symbol.asyncIterator]().next()).value).toMatchObject({ message: { content: "/inspect 42" } });
    await runner.stop();
  });

  it("keeps live coordinator provenance separate from untrusted text through Claude delivery", async () => {
    const nimis: NimisMcp = { server: () => ({ name: "nimis", instructions: "", tools: [] }), call: async () => ({ content: [] }) };
    const runner = new ClaudeRunner(thread, { onEvent: () => {}, requestApproval: vi.fn(), onExit: () => {}, nimis });
    const origin = "Immediate idleOnly delivery from coordinator.";
    runner.send({ origin, text: "Check the current PR", images: [] }, "delegated");
    expect((await session.prompt![Symbol.asyncIterator]().next()).value).toMatchObject({
      uuid: "delegated", message: { content: [{ type: "text", text: origin }, { type: "text", text: "Check the current PR" }] },
    });
    await runner.stop();
  });

  it("sends only the user's own @-mentions as mentions", async () => {
    const nimis: NimisMcp = { server: () => ({ name: "nimis", instructions: "", tools: [] }), call: async () => ({ content: [] }) };
    const runner = new ClaudeRunner(thread, { onEvent: () => {}, requestApproval: vi.fn(), onExit: () => {}, nimis });
    const input = session.prompt![Symbol.asyncIterator]();
    runner.send({ text: "Read @src/a.ts", images: [], fromUser: true }, "user");
    runner.send({ text: "Read @src/a.ts", images: [] }, "other", "next");
    expect((await input.next()).value).toMatchObject({ message: { content: "Read @src/a.ts" } });
    expect((await input.next()).value).toMatchObject({ message: { content: "Read @ src/a.ts" } });
    await runner.stop();
  });

  it("passes a correction to the SDK once with the original ID and next priority", async () => {
    const nimis: NimisMcp = { server: () => ({ name: "nimis", instructions: "", tools: [] }), call: async () => ({ content: [] }) };
    const runner = new ClaudeRunner(thread, { onEvent: () => {}, requestApproval: vi.fn(), onExit: () => {}, nimis });
    const input = session.prompt![Symbol.asyncIterator]();
    runner.send({ text: "work", images: [] }, "first");
    runner.send({ text: "correction", images: [] }, "second", "next");
    await runner.stop();
    const first = await input.next();
    expect(first.value).toMatchObject({ uuid: "first" });
    expect(first.value).not.toHaveProperty("priority");
    expect((await input.next()).value).toMatchObject({ uuid: "second", priority: "next" });
    expect((await input.next()).done).toBe(true);
  });

  it("starts Claude Code with what the session's environment should add", async () => {
    const nimis: NimisMcp = { server: () => ({ name: "nimis", instructions: "", tools: [] }), call: async () => ({ content: [] }) };
    let out = "";
    session.run = async (options) => {
      const child = (options.spawnClaudeCodeProcess as (o: unknown) => ChildProcess)({ command: process.execPath, args: ["-p", "[process.env.CARGO_BUILD_JOBS, process.env.KEPT].join()"], env: { ...process.env, KEPT: "yes" }, cwd: process.cwd(), signal: new AbortController().signal });
      child.stdout!.on("data", (data: Buffer) => (out += data));
      await new Promise<void>((resolve) => child.once("close", () => resolve()));
    };
    try {
      new ClaudeRunner(thread, { onEvent: () => {}, requestApproval: vi.fn(), onExit: () => {}, nimis, env: { CARGO_BUILD_JOBS: "3" } });
      await vi.waitFor(() => expect(out.trim()).toBe("3,yes"), 10_000);
    } finally {
      session.run = undefined;
    }
  });

  it("adds the end of Claude Code's stderr to the error it exits with", async () => {
    const nimis: NimisMcp = { server: () => ({ name: "nimis", instructions: "", tools: [] }), call: async () => ({ content: [] }) };
    const exits: (Error | null)[] = [];
    session.run = async (options) => {
      const spawnClaude = options.spawnClaudeCodeProcess as (o: unknown) => { once(e: "exit", l: () => void): void };
      const child = spawnClaude({ command: process.execPath, args: ["-e", "process.stderr.write('Invalid API key')"], env: process.env, cwd: process.cwd(), signal: new AbortController().signal });
      await new Promise<void>((resolve) => child.once("exit", resolve));
      throw new Error("Claude Code process exited with code 1");
    };
    try {
      new ClaudeRunner(thread, { onEvent: () => {}, requestApproval: vi.fn(), onExit: (e) => exits.push(e), nimis });
      await vi.waitFor(() => expect(exits).toHaveLength(1), 10_000);
      expect(exits[0]?.message).toBe("Claude Code process exited with code 1. stderr: Invalid API key");
    } finally {
      session.run = undefined;
    }
  });

  it("reports no error when it's stopped while waiting for the rest of Claude Code's stderr", async () => {
    const nimis: NimisMcp = { server: () => ({ name: "nimis", instructions: "", tools: [] }), call: async () => ({ content: [] }) };
    const exits: (Error | null)[] = [];
    let child!: ChildProcess;
    let stopped!: Promise<void>;
    session.run = async (options) => {
      const spawnClaude = options.spawnClaudeCodeProcess as (o: unknown) => ChildProcess;
      // What it leaves running keeps its stderr open, so the wait lasts as long as it may.
      child = spawnClaude({ command: "/bin/sh", args: ["-c", "echo 'bad flag' >&2; sleep 30 & exit 1"], env: process.env, cwd: process.cwd(), signal: new AbortController().signal });
      await new Promise<void>((resolve) => child.once("exit", () => {
        // Runs once the error below has reached the runner, and before any timer.
        setImmediate(() => {
          expect(exits).toEqual([]);
          stopped = runner.stop();
        });
        resolve();
      }));
      throw new Error("Claude Code process exited with code 1");
    };
    const runner = new ClaudeRunner(thread, { onEvent: () => {}, requestApproval: vi.fn(), onExit: (e) => exits.push(e), nimis });
    try {
      await vi.waitFor(() => expect(exits).toHaveLength(1), 10_000);
      await stopped;
      expect(exits).toEqual([null]);
    } finally {
      session.run = undefined;
      process.kill(-child.pid!, "SIGKILL");
    }
  });

  it("starts Claude Code itself, so its process is recorded", async () => {
    const nimis: NimisMcp = { server: () => ({ name: "nimis", instructions: "", tools: [] }), call: async () => ({ content: [] }) };
    const tracked: number[] = [];
    const runner = new ClaudeRunner(thread, { onEvent: () => {}, requestApproval: vi.fn(), onExit: () => {}, nimis, track: (c) => tracked.push(c.pid!) });
    const spawnClaude = session.options!.spawnClaudeCodeProcess as (o: unknown) => { once(e: "exit", l: () => void): void; pid?: number };
    const child = spawnClaude({ command: process.execPath, args: ["-e", ""], env: process.env, cwd: process.cwd(), signal: new AbortController().signal });
    expect(tracked).toEqual([child.pid]);
    await new Promise<void>((resolve) => child.once("exit", resolve));
    await runner.stop();
  });

  it("gives the session the lookup helper only when it's given a lookup model", async () => {
    const nimis: NimisMcp = { server: () => ({ name: "nimis", instructions: "", tools: [] }), call: async () => ({ content: [] }) };
    const base = { onEvent: () => {}, requestApproval: async () => ({ allow: false as const, message: "" }), onExit: () => {}, nimis };
    let runner = new ClaudeRunner({ ...thread, assistant: true }, { ...base, lookupModel: "claude-haiku-5-5" });
    expect(session.options?.agents).toEqual({
      lookup: expect.objectContaining({ model: "claude-haiku-5-5", tools: ["mcp__nimis__search_code", "mcp__nimis__read_code", "mcp__nimis__git_log"], maxTurns: 10 }),
    });
    await runner.stop();
    runner = new ClaudeRunner({ ...thread, assistant: true }, base);
    expect(session.options?.agents).toBeUndefined();
    await runner.stop();
  });

  it("starts the session at the thread's model and effort, and changes a live session's effort", async () => {
    const server = { name: "nimis", instructions: "nimis's tools", tools: [] };
    const nimis: NimisMcp = { server: vi.fn(() => server), call: async () => ({ content: [] }) };
    const runner = new ClaudeRunner(thread, { onEvent: () => {}, requestApproval: async () => ({ allow: false, message: "" }), onExit: () => {}, nimis });
    expect(session.options).toMatchObject({ model: "claude-opus-5-5", effort: "high", permissionMode: "auto" });
    // nimis's own tools are served to the session, from a server made for it.
    expect(session.options?.mcpServers).toEqual({ nimis: expect.objectContaining({ type: "sdk", name: "nimis" }) });
    expect(nimis.server).toHaveBeenCalledTimes(1);

    expect(await runner.setPermissionMode("bypassPermissions")).toBe("auto");
    session.setPermissionMode.mockResolvedValueOnce(undefined);
    expect(await runner.setPermissionMode("bypassPermissions")).toBeNull();
    await runner.setEffort("low");
    expect(session.applyFlagSettings).toHaveBeenCalledWith({ effortLevel: "low" });
    await runner.stop();
  });

  it("forks a fork's first session from its parent's, cut off after the reply, and resumes its own after that", async () => {
    const nimis: NimisMcp = { server: vi.fn(() => ({ name: "nimis", instructions: "", tools: [] })), call: async () => ({ content: [] }) };
    const hooks = { onEvent: () => {}, requestApproval: async () => ({ allow: false as const, message: "" }), onExit: () => {}, nimis };
    const forkedFrom = { threadId: "parent", seq: 7, sessionId: "parent-session", messageUuid: "reply-uuid", commit: "abcdef0123", cwds: ["/work/parent"] };
    const fork = { ...thread, cwd: "/work/fork", branch: "me/fork", forkedFrom };
    const first = new ClaudeRunner(fork, hooks);
    expect(session.options).toMatchObject({ resume: "parent-session", forkSession: true, resumeSessionAt: "reply-uuid" });
    // Told where it works now, since the conversation's paths are the parent's.
    const prompt = session.options?.systemPrompt as { append?: string };
    expect(prompt).toMatchObject({ type: "preset", preset: "claude_code" });
    expect(prompt.append).toContain("happened in the folder /work/parent, which belongs to other threads");
    expect(prompt.append).toContain("/work/fork on branch me/fork, which started from commit abcdef0");
    // And that the parent's uncommitted edits didn't come along.
    expect(prompt.append).toContain("only what was committed at abcdef0");
    await first.stop();

    // One that moved here from another provider has no session to fork.
    const moved = new ClaudeRunner(fork, { ...hooks, freshSession: true });
    for (const option of ["resume", "forkSession", "resumeSessionAt"]) expect(session.options?.[option as "resume"]).toBeUndefined();
    await moved.stop();

    const later = new ClaudeRunner({ ...fork, sessionId: "own-session" }, hooks);
    expect(session.options?.resume).toBe("own-session");
    expect(session.options).not.toHaveProperty("forkSession");
    expect(session.options).not.toHaveProperty("resumeSessionAt");
    // Still told, every session: the earlier paths are still in the conversation.
    expect((session.options?.systemPrompt as { append?: string }).append).toContain("/work/parent");
    await later.stop();

    // A fork of a fork is warned off every earlier thread's folder, not only its parent's.
    const grandchild = new ClaudeRunner({ ...fork, cwd: "/work/grandchild", forkedFrom: { ...forkedFrom, cwds: ["/work/parent", "/work/fork"] } }, hooks);
    expect((session.options?.systemPrompt as { append?: string }).append).toContain("happened in the folders /work/parent, /work/fork, which belong to other threads");
    await grandchild.stop();

    // The files attached before it are its own too, by the same last folder and name.
    const files = ["/images/fork/files/0a1b/data.csv", "/images/fork/files/2c3d/log.txt"];
    const given = new ClaudeRunner({ ...fork, forkedFrom: { ...forkedFrom, files } }, hooks);
    expect((session.options?.systemPrompt as { append?: string }).append).toContain("find it under the same folder and file name in /images/fork/files.");
    await given.stop();

    // Ordinary threads use native blocking questions.
    const plain = new ClaudeRunner(thread, hooks);
    expect(session.options?.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: `${questionGuidance("ask", false)}\n\n${INTERFACE_NOTES}\n\n${DASHBOARD_NOTES}\n\n${DESKTOP_GUIDANCE}\n\n${REPORT_NOTES}` });
    await plain.stop();

    // The assistant is told how it works, every session.
    const assistant = new ClaudeRunner({ ...thread, assistant: true, sessionId: "its-session", questionStep: "decide" }, hooks);
    expect(session.options?.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: `${questionGuidance("decide", true)}\n\n${INTERFACE_NOTES}\n\n${DASHBOARD_NOTES}\n\n${DESKTOP_GUIDANCE}\n\n${ASSISTANT_INSTRUCTIONS}\n\n${ASSISTANT_ROUTING}\n\n${ASSISTANT_DASHBOARD}` });
    expect((session.options?.systemPrompt as { append: string }).append).not.toContain("**Your choice:**");
    expect((session.options?.systemPrompt as { append: string }).append).toContain("delegate every repository edit, commit and PR creation or update, however small, to a visible Nimis project thread");
    await assistant.stop();
  });

  it("keeps a rule's ask the user's when it could hide a safety check", () => {
    const t = (c: string) => mayHideCheck("Bash", { command: c });
    const w = (p: string) => mayHideCheck("Write", { file_path: p });
    const yes = ["rm -rf ~", "\\rm -rf ~", "/bin/rm -rf /", "'rm' -rf ~", "\"rm\" -rf ~", "find . -exec /bin/rm {} +", "cp x ~/.zprofile", "echo > .ripgreprc",
      "echo x >.bashrc", "cat a > .claude/x", "r''m -rf ~", "eval \"$X\"", "bash -c \"$X\"", "bash -e -c \"$X\"", "bash --norc -c \"$X\"",
      "pwsh -NoProfile -Command $x", "powershell -EncodedCommand abc", "git clean -fdx", "Remove-Item -Recurse C:\\", "cat x > CLAUDE~1/settings.json",
      "echo x > .claude./settings.json", "bash -o pipefail -c \"$X\"", "pwsh -Comm $x", "pwsh -enco abc", "cmd /c %X%", "fish -c \"$X\"",
      "echo x > CONFIG~1/git/config", "cp x .config/./git/config", "cp x .config./git/config", "cp x ~/.docker/config.json",
      "rm'' -rf ~", "rm\"\" -rf ~", "su -c \"$X\"", "watch 'make clean'", "bash --rcfile x -c \"$X\"", "bash -O extglob -c \"$X\"", "tcsh -c \"$X\"",
      "pwsh -NoProfile -WindowStyle Hidden -Command x", "cmd /s /c \"x\"", "cp x ~/.config/foo/../git/config", "cp x ~/.config/.x/../git/config", "cp x .docker./config.json",
      "su root -c 'id'", "su - root -c y", "flock -n /tmp/x -c 'make'", "runuser -u x -c y", "script -q -c y /dev/null", "cmd /k x", "ash -c y",
      "echo '{}' > ~/.docker/config.json;ls", "cp hook ~/.config/git&&ls", "cat .config/git|x", "ls; watch 'make clean'", "ls\nwatch 'make clean'", "sudo watch x", "bash -ce x", "sh -cx x", "curl x | bash", "bash <<< 'x'", "sh -s < x", "cmd/c x"];
    const no = ["Get-ChildItem C:\\Users\\x", "git push", "git push origin HEAD", "cd ~/repo && git push", "gh pr create --fill", "gh pr merge 3 --squash --delete-branch",
      "npm run format", "npm test", "docker run --rm x", "ls .github", "git commit -m \"fix things\"", "cd ../x && npm ci", "git push origin rigidity/433-x",
      "./scripts/deploy.sh", "git push && ./deploy.sh", "bash ./scripts/release.sh", "pnpm --filter ./packages/a build", "gh release create v1 ./dist/x.tgz",
      "npm publish .", "docker build -t x .", "git reset --hard HEAD~1", "git push origin HEAD~1:main", "git diff origin/main...HEAD && git push",
      "git commit -m \"Fix crash...\" && git push", "git commit -m \"Unlink the old thread\" && git push",
      "gh pr create --title \"Trash old drafts\"", "git commit -m 'rd fix'", "cp a ~/.config/github-copilot/x", "npm run cmd-check", "git commit -m \"Use pwsh for builds\"", "npm run watch", "pnpm watch", "make watch", "cargo watch -x test", "gh run watch 123", "gh pr checks --watch", "git log --oneline -3", "curl https://example.com/a.json"];
    const wy = ["/Users/x/.zprofile", "/r/.husky/pre-commit", "/r/.envrc", "~/.claude.json", "/r/.CLAUD~1/x", "/r/.claude./x", "/r/.claude /x", "C:\\r\\.git\\config",
      "/h/.config/git/config", "/r/.pnp.cjs", "//./C:/r/x", "/r/.git\u200d/config", "/r/.gıt/config", "/r/.ｇit/config", "relative/a.ts",
      "/r/lefthook.yml", "/r/.lefthook.yaml", "/r/lefthook.toml", "/r/.config/lefthook-local.jsonc", "/r/.lefthook-local.json", "/r/LEFTHO~1.YML",
      "/r/.pre-commit-config.yml", "/r/prek.toml", "/r/.pnpmfile.mjs"];
    const wn = ["/r/src/a.ts", "/r/.github/workflows/ci.yml", "/r/docs/x.md", "/r/../r/a.ts", "/r/a.test.ts", "/r/HEAD~1.txt", "/r/docs/lefthook.md", "/r/lefthook-notes.yml"];
    expect(yes.filter(c => !t(c))).toEqual([]);
    expect(no.filter(t)).toEqual([]);
    expect(wy.filter(p => !w(p))).toEqual([]);
    expect(wn.filter(w)).toEqual([]);
    // Linear on long option lists, since this runs on the main process.
    const started = performance.now();
    t("sh" + " -o a".repeat(2000) + " y");
    t("pwsh" + " -x a".repeat(2000) + " y");
    expect(t("git push " + "a".repeat(5000))).toBe(true);
    for (const long of ["sh ".repeat(1300), "cmd ".repeat(1000), "a".repeat(3990), " ".repeat(3990) + "/", "x/".repeat(1990)]) t(long);
    expect(performance.now() - started).toBeLessThan(1500);
    // A write through a symlink is checked where it lands.
    const dir = mkdtempSync(join(tmpdir(), "nimis-hide-"));
    try {
      mkdirSync(join(dir, ".git"));
      symlinkSync(join(dir, ".git"), join(dir, "link"));
      expect(w(join(dir, "link", "hooks", "pre-commit"))).toBe(true);
      expect(w(join(dir, "src", "a.ts"))).toBe(false);
      // Also when the link's target doesn't exist yet, and when the file itself is a link.
      mkdirSync(join(dir, ".git", "hooks"));
      symlinkSync(join(dir, ".git", "hooks", "pre-commit"), join(dir, "hook"));
      expect(w(join(dir, "hook"))).toBe(true);
      writeFileSync(join(dir, ".git", "config"), "");
      symlinkSync(join(dir, ".git", "config"), join(dir, "config-link"));
      expect(w(join(dir, "config-link"))).toBe(true);
      // A relative dangling link, one inside a linked folder, and a link loop.
      symlinkSync("./.git/hooks/post-commit", join(dir, "rel-hook"));
      expect(w(join(dir, "rel-hook"))).toBe(true);
      mkdirSync(join(dir, ".claude", "d"), { recursive: true });
      symlinkSync(join(dir, ".claude", "d"), join(dir, "sub"));
      symlinkSync("../settings.json", join(dir, ".claude", "d", "l"));
      expect(w(join(dir, "sub", "l"))).toBe(true);
      symlinkSync(join(dir, "loop-b"), join(dir, "loop-a"));
      symlinkSync(join(dir, "loop-a"), join(dir, "loop-b"));
      expect(w(join(dir, "loop-a"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("forwards sub-agents' whole chat, their controls, and which sub-agent asks for approval", async () => {
    const requestApproval = vi.fn<RunnerHooks["requestApproval"]>(async () => ({ allow: true, input: { command: "ls -a" } }));
    const nimis: NimisMcp = { server: vi.fn(() => ({ name: "nimis", instructions: "", tools: [] })), call: async () => ({ content: [] }) };
    const runner = new ClaudeRunner(thread, { onEvent: () => {}, requestApproval, onExit: () => {}, nimis });
    expect(session.options).toMatchObject({ forwardSubagentText: true });

    const canUseTool = session.options!.canUseTool as (name: string, input: unknown, options: Record<string, unknown>) => Promise<unknown>;
    const signal = new AbortController().signal;
    // nimis's decision goes back to Claude Code as a permission result.
    expect(await canUseTool("Bash", { command: "ls" }, { signal, toolUseID: "toolu_1", agentID: "task_1", decisionReason: "asks" })).toEqual({ behavior: "allow", updatedInput: { command: "ls -a" } });
    expect(requestApproval).toHaveBeenCalledWith("Bash", { command: "ls" }, "toolu_1", "asks", signal, "task_1", null, false);
    await canUseTool("Bash", { command: "rm -rf x" }, { signal, toolUseID: "toolu_3", decisionReason: "dangerous rm", decisionReasonType: "safetyCheck" });
    expect(requestApproval).toHaveBeenLastCalledWith("Bash", { command: "rm -rf x" }, "toolu_3", "dangerous rm", signal, undefined, "check", false);
    // One that matched an ask rule the user set is theirs to allow, or a watcher's on their request.
    await canUseTool("Bash", { command: "git push" }, { signal, toolUseID: "toolu_5", matchedAskRule: "Bash(git push:*)" });
    expect(requestApproval).toHaveBeenLastCalledWith("Bash", { command: "git push" }, "toolu_5", undefined, signal, undefined, null, "rule");
    // The usual shape of an ask rule, and the user's own hook asking.
    for (const decisionReasonType of ["rule", "hook"]) {
      await canUseTool("Bash", { command: "git push" }, { signal, toolUseID: "toolu_6", decisionReasonType });
      expect(requestApproval).toHaveBeenLastCalledWith("Bash", { command: "git push" }, "toolu_6", undefined, signal, undefined, null, "rule");
    }
    // A rule ask hides any safety check it stood in for, so a call that could have been one stays the user's.
    for (const [tool, input] of [["Bash", { command: "rm -rf ~" }], ["Bash", { command: "cd x && git clean -fdx" }], ["PowerShell", { command: "Remove-Item -Recurse C:\\" }],
      ["Bash", { command: "echo x >> ~/.zshrc" }], ["Monitor", { command: "find . -delete" }], ["Write", { file_path: "/repo/.claude/settings.json" }],
      ["Edit", { file_path: "/repo/.git/hooks/pre-commit" }], ["NotebookEdit", {}]] as const) {
      await canUseTool(tool, input, { signal, toolUseID: "toolu_10", decisionReasonType: "rule" });
      expect(requestApproval).toHaveBeenLastCalledWith(tool, input, "toolu_10", undefined, signal, undefined, null, true);
    }
    for (const [tool, input] of [["Bash", { command: "gh pr merge 3 --delete-branch" }], ["Write", { file_path: "/repo/.github/workflows/ci.yml" }], ["WebFetch", { url: "https://example.com/rm" }]] as const) {
      await canUseTool(tool, input, { signal, toolUseID: "toolu_11", matchedAskRule: "x" });
      expect(requestApproval).toHaveBeenLastCalledWith(tool, input, "toolu_11", undefined, signal, undefined, null, "rule");
    }
    // Leaving the sandbox, the user's own block on reads outside the folder, and an organization's limit or ask rule.
    for (const options of [{ decisionReasonType: "workingDir" }, { decisionReasonType: "sandboxOverride" }, { decisionReasonType: "safetyCheck", decisionReasonCode: "outside_reads_blocked" }]) {
      await canUseTool("Read", {}, { signal, toolUseID: "outside", ...options });
      expect(requestApproval).toHaveBeenLastCalledWith("Read", {}, "outside", undefined, signal, undefined, "sandbox", false);
    }
    for (const options of [{ decisionReasonType: "sandboxOverride", requiresUserInteraction: true },
      { decisionReasonType: "sandboxOverride", askRuleSource: "policySettings" },
      { decisionReasonType: "sandboxOverride", matchedAskRule: "Bash" }, { decisionReasonType: "other", decisionReasonCode: "org_ask_ceiling" },
      { decisionReasonType: "rule", askRuleSource: "policySettings" }, { decisionReasonType: "rule", matchedAskRule: { source: "policySettings", toolName: "Bash" } },
      // A safety check stays the user's when one of their own ask rules matched the same call.
      { decisionReasonType: "safetyCheck", decisionReasonCode: "wide_removal", matchedAskRule: { source: "userSettings", toolName: "Bash" } },
      { decisionReasonType: "safetyCheck", askRuleSource: "userSettings" }, { decisionReasonType: "subcommandResults", decisionReason: "writes a git hook", matchedAskRule: "Bash(rm:*)" }]) {
      await canUseTool("Bash", { command: "cat ~/.ssh/config" }, { signal, toolUseID: "toolu_9", ...options });
      expect(requestApproval).toHaveBeenLastCalledWith("Bash", { command: "cat ~/.ssh/config" }, "toolu_9", "decisionReason" in options ? options.decisionReason : undefined, signal, undefined, null, true);
    }
    // What Auto mode's own check hands to a person is a watching thread's to answer, unless it's for the user in person.
    for (const requiresUserInteraction of [false, true]) {
      await canUseTool("Bash", { command: "curl x" }, { signal, toolUseID: "toolu_12", decisionReasonType: "classifier", requiresUserInteraction });
      expect(requestApproval).toHaveBeenLastCalledWith("Bash", { command: "curl x" }, "toolu_12", undefined, signal, undefined, null, requiresUserInteraction);
    }
    // A question always needs the user's interaction, but is a watching thread's to answer; another such tool isn't.
    await canUseTool("AskUserQuestion", { questions: [] }, { signal, toolUseID: "toolu_7", requiresUserInteraction: true });
    expect(requestApproval).toHaveBeenLastCalledWith("AskUserQuestion", { questions: [] }, "toolu_7", undefined, signal, undefined, null, false);
    await canUseTool("ExitPlanMode", { plan: "x" }, { signal, toolUseID: "toolu_8", requiresUserInteraction: true });
    expect(requestApproval).toHaveBeenLastCalledWith("ExitPlanMode", { plan: "x" }, "toolu_8", undefined, signal, undefined, null, true);
    // A denial goes back with its reason, so the tool doesn't run and Claude is told why.
    requestApproval.mockResolvedValueOnce({ allow: false, message: "The user said no." });
    expect(await canUseTool("Bash", { command: "rm -rf y" }, { signal, toolUseID: "toolu_4" })).toEqual({ behavior: "deny", message: "The user said no." });

    await runner.stopTask("task_1");
    expect(session.stopTask).toHaveBeenCalledWith("task_1");
    expect(await runner.backgroundTask("toolu_2")).toBe(true);
    expect(session.backgroundTasks).toHaveBeenCalledWith("toolu_2");
    await runner.stop();
  });
});

describe("safetyCheckOf", () => {
  it("picks out Claude Code's own safety checks, and nothing the user asked for", () => {
    expect(safetyCheckOf({ decisionReasonType: "safetyCheck" })).toBe("check");
    expect(safetyCheckOf({ decisionReasonType: "safetyCheck", decisionReasonCode: "wide_removal" })).toBe("wide-removal");
    // A compound command counts when its reason is a nested safety check's warning, and not without one.
    expect(safetyCheckOf({ decisionReasonType: "subcommandResults", decisionReason: "Dangerous rm in cd x && rm -rf y" })).toBe("check");
    expect(safetyCheckOf({ decisionReasonType: "subcommandResults" })).toBeNull();
    expect(safetyCheckOf({ decisionReasonType: "subcommandResults", decisionReason: " " })).toBeNull();
    // The user's own ask rules, read block and hooks, and questions for the user, still ask.
    expect(safetyCheckOf({ decisionReasonType: "rule" })).toBeNull();
    expect(safetyCheckOf({ decisionReasonType: "hook" })).toBeNull();
    expect(safetyCheckOf({ decisionReasonType: "safetyCheck", decisionReasonCode: "outside_reads_blocked" })).toBe("sandbox");
    expect(safetyCheckOf({ decisionReasonType: "safetyCheck", matchedAskRule: { source: "userSettings", toolName: "Bash" } })).toBeNull();
    expect(safetyCheckOf({ decisionReasonType: "subcommandResults", decisionReason: "warning", askRuleSource: "userSettings" })).toBeNull();
    expect(safetyCheckOf({ decisionReasonType: "safetyCheck", requiresUserInteraction: true })).toBeNull();
    // An older CLI that doesn't say why.
    expect(safetyCheckOf({})).toBeNull();
  });
});

describe("spawnClaudeCode", () => {
  it("starts Claude Code in a process group of its own, records it, and keeps the end of its stderr", async () => {
    const { spawnClaudeCode, withStderr } = await import("./runner");
    const { execFileSync } = await import("node:child_process");
    const stderr: StderrTail = { tail: "" };
    const tracked: number[] = [];
    const child = spawnClaudeCode(
      { command: process.execPath, args: ["-e", "process.stderr.write('bad flag'); process.stdin.resume(); process.stdin.on('end', () => process.exit(2))"], env: process.env, cwd: process.cwd(), signal: new AbortController().signal },
      stderr,
      (c) => tracked.push(c.pid!),
    );
    const pid = (child as unknown as { pid: number }).pid;
    expect(tracked).toEqual([pid]);
    expect(Number(execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim())).toBe(pid);
    readAfterExit(child as unknown as ChildProcess);
    const error = new Promise<Error>((resolve) => child.once("exit", () => {
      expect(stderr.tail).toBe("");
      resolve(withStderr(new Error("Claude Code process exited with code 2"), stderr));
    }));
    child.stdin.end();
    expect((await error).message).toBe("Claude Code process exited with code 2. stderr: bad flag");
    expect((await withStderr(new Error("Claude Code process exited with code 2. stderr: x"), { tail: "y" })).message).toBe("Claude Code process exited with code 2. stderr: x");
    expect((await withStderr(new Error("Something else"), { tail: "y" })).message).toBe("Something else");
  });

  it("doesn't wait for good when something Claude Code started keeps its stderr open", async () => {
    const { spawnClaudeCode, withStderr } = await import("./runner");
    const stderr: StderrTail = { tail: "" };
    const child = spawnClaudeCode({ command: "/bin/sh", args: ["-c", "echo 'bad flag' >&2; sleep 30 & exit 2"], env: process.env, cwd: process.cwd(), signal: new AbortController().signal }, stderr);
    try {
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
      expect((await withStderr(new Error("Claude Code process exited with code 2"), stderr)).message).toBe("Claude Code process exited with code 2. stderr: bad flag");
    } finally {
      process.kill(-(child as unknown as ChildProcess).pid!, "SIGKILL");
    }
  });
});
