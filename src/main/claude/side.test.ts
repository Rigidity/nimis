import type { SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { isAlive, readAfterExit, tempDir } from "../../test/helpers";
import type { AgentEvent } from "../runner";
import { identityOf } from "../accounts";
import type { SideRequest } from "../sideChat";

type Options = Record<string, unknown> & { abortController: AbortController; spawnClaudeCodeProcess(options: SpawnOptions): ChildProcess };
/** A stand-in SDK that starts a process which only ends when it's stopped, and gives what `messages` says. */
const sdk = vi.hoisted(() => ({ who: {} as Record<string, unknown>, calls: [] as { prompt: unknown; options: Record<string, unknown> }[], messages: [] as unknown[], hang: false, command: process.execPath, crash: undefined as string | undefined }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: ({ prompt, options }: { prompt: string | AsyncIterable<unknown>; options: Options }) => {
    sdk.calls.push({ prompt, options });
    const { signal } = options.abortController;
    const child = options.spawnClaudeCodeProcess({ command: sdk.command, args: ["-e", sdk.crash ?? "setTimeout(() => {}, 60000)"], cwd: options.cwd as string, env: { ...process.env }, signal }).on("error", () => {});
    if (sdk.crash) readAfterExit(child);
    const answers = (async function* () {
      if (typeof prompt !== "string" && (await prompt[Symbol.asyncIterator]().next()).done) return;
      yield* sdk.messages;
      if (sdk.crash) {
        const code = await new Promise((exited) => child.once("exit", exited));
        throw new Error(`Claude Code process exited with code ${code}`);
      }
      if (sdk.hang && !signal.aborted) await new Promise((stop) => signal.addEventListener("abort", stop));
      signal.throwIfAborted();
    })();
    return Object.assign(answers, { accountInfo: async () => sdk.who, close: () => {} });
  },
}));

// The test setup file already loaded the backend (and the real SDK) through the test helpers.
vi.resetModules();
const { askClaudeSide, sideCallAllowed, sideOptions } = await import("./side");
const { askSide } = await import("../providers");

function folder() {
  const root = tempDir();
  const cwd = join(root, "repo");
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(root, "secret.txt"), "secret");
  writeFileSync(join(cwd, "src", "a.ts"), "a");
  symlinkSync(join(root, "secret.txt"), join(cwd, "link.txt"));
  symlinkSync(root, join(cwd, "up"));
  return { root, cwd };
}

describe("sideCallAllowed", () => {
  it("allows reading and searching inside the folder", () => {
    const { cwd } = folder();
    for (const [tool, input] of [
      ["Read", { file_path: join(cwd, "src/a.ts") }], ["Read", { file_path: "src/a.ts" }], ["Read", { file_path: "src/not-there.ts" }],
      ["Grep", { pattern: "../x|~y" }], ["Grep", { pattern: "a", path: "src" }],
      ["Glob", { pattern: "**/*.{ts,tsx}" }], ["Glob", { pattern: join(cwd, "src/*.ts") }], ["Glob", { pattern: "*", path: cwd }],
    ] as const) expect([tool, input, sideCallAllowed(cwd, tool, input)]).toEqual([tool, input, true]);
  });

  it("refuses anything outside it, through links too", () => {
    const { root, cwd } = folder();
    for (const [tool, input] of [
      ["Read", { file_path: join(root, "secret.txt") }], ["Read", { file_path: "../secret.txt" }], ["Read", { file_path: "link.txt" }], ["Read", { file_path: "up/secret.txt" }],
      ["Read", { file_path: "~/.ssh/id_rsa" }], ["Read", {}], ["Read", null], ["Read", { file_path: " src/a.ts" }], ["Read", { file_path: `${cwd}-other/a` }],
      ["Grep", { pattern: "a", path: ".." }], ["Grep", { pattern: "a", path: "up" }], ["Grep", { pattern: "a", path: "~" }],
      // Claude Code trims these, and then they're somewhere else.
      ["Grep", { pattern: "a", path: ` ${root}` }], ["Grep", { pattern: "a", path: `\t${root}` }], ["Grep", { pattern: "a", path: " ~" }], ["Glob", { pattern: "*", path: ` ${root}` }], ["Glob", { pattern: ` ${root}/*` }],
      ["Glob", { pattern: "up/*" }], ["Glob", { pattern: "../up/*", path: "src" }],
      ["Glob", { pattern: "../*" }], ["Glob", { pattern: "src/../../*" }], ["Glob", { pattern: "~/*" }], ["Glob", { pattern: join(root, "*") }], ["Glob", { pattern: "/**" }], ["Glob", { pattern: "*", path: "/" }], ["Glob", {}],
    ] as const) expect([tool, input, sideCallAllowed(cwd, tool, input)]).toEqual([tool, input, false]);
  });

  it("refuses every other tool, even inside the folder", () => {
    const { cwd } = folder();
    for (const tool of ["Bash", "Write", "Edit", "NotebookEdit", "WebFetch", "Agent", "Skill", "mcp__nimis__send_message", "read"]) {
      expect(sideCallAllowed(cwd, tool, { file_path: join(cwd, "src/a.ts"), command: "ls" })).toBe(false);
    }
  });
});

describe("sideOptions", () => {
  const request = (cwd: string): SideRequest => ({ provider: "claude", cwd, sessionId: "original", model: "haiku", effort: "low", prompt: "Side question: hi" });

  it("copies the session without saving it, with nothing that can act", () => {
    const options = sideOptions(request("/repo"));
    expect(options).toMatchObject({
      resume: "original", forkSession: true, persistSession: false, tools: ["Read", "Grep", "Glob"], permissionMode: "dontAsk",
      mcpServers: {}, strictMcpConfig: true, settingSources: ["user"], settings: { disableAllHooks: true, disableSkillShellExecution: true }, settingsDelivery: "argv", extraArgs: { "disable-slash-commands": null }, verbatimPrompts: true,
    });
    expect(options).not.toHaveProperty("allowDangerouslySkipPermissions");
  });

  it("denies a call outside the folder before any rule of the user's is asked", async () => {
    const { root, cwd } = folder();
    const [hook] = sideOptions(request(cwd)).hooks.PreToolUse[0]!.hooks;
    const call = (tool_name: string, tool_input: unknown) => hook!({ hook_event_name: "PreToolUse", tool_name, tool_input });
    expect(await call("Read", { file_path: join(cwd, "src/a.ts") })).toEqual({});
    for (const denied of [call("Read", { file_path: join(root, "secret.txt") }), call("Bash", { command: "ls" })]) {
      expect(await denied).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    }
  });
});

describe("askClaudeSide", () => {
  const start = (over: { hang?: boolean; messages?: unknown[]; command?: string; crash?: string } = {}) => {
    Object.assign(sdk, { hang: false, messages: [], command: process.execPath, crash: undefined, ...over });
    const cwd = tempDir();
    const abort = new AbortController();
    const pids: number[] = [];
    const events: AgentEvent[] = [];
    const request: SideRequest = { provider: "claude", cwd, sessionId: "original", model: "haiku", effort: "low", prompt: "Side question: hi" };
    const done = askClaudeSide(request, { signal: abort.signal, onEvent: (e) => events.push(e), track: (child) => void pids.push(child.pid!) });
    return { request, abort, pids, events, done };
  };

  it("asks with the read-only options, tracks its process, and has it gone by the time it's done", async () => {
    const { request, pids, events, done } = start({ messages: [{ type: "result", subtype: "success", is_error: false, result: "hi", total_cost_usd: 0.001 }] });
    await done;
    const { prompt, options } = sdk.calls.at(-1)!;
    expect(prompt).toBe(request.prompt);
    const { hooks: _hooks, ...expected } = sideOptions(request);
    expect(options).toMatchObject(expected);
    expect(options.hooks).toHaveProperty("PreToolUse");
    expect(events).toContainEqual(expect.objectContaining({ type: "record", event: expect.objectContaining({ kind: "turn-end", ok: true }) }));
    expect(pids).toHaveLength(1);
    expect(isAlive(pids[0]!)).toBe(false);
  });

  it("runs as the added account the thread is on, or not at all", async () => {
    const account = { key: "claude:work" as const, provider: "claude" as const, label: "Work", home: "/accounts/work", identity: identityOf("me@example.com", null) };
    const run = async (email: string) => {
      sdk.who = { email, subscriptionType: "max", apiProvider: "firstParty" };
      const seen = join(tempDir(), "folder");
      Object.assign(sdk, { hang: false, crash: `require("fs").writeFileSync(${JSON.stringify(seen)}, process.env.CLAUDE_CONFIG_DIR)`, command: process.execPath, messages: [] });
      const request: SideRequest = { provider: "claude", cwd: tempDir(), sessionId: "original", model: null, effort: "low", prompt: "hi", account };
      const failed = await askClaudeSide(request, { signal: new AbortController().signal, onEvent: () => {}, track: () => {} }).then(() => null, (err: Error) => err.message);
      return { failed, ran: () => readFileSync(seen, "utf8") };
    };
    const asked = await run("me@example.com");
    // It got the question, and its process ended by itself.
    expect(asked.failed).toBe("Claude Code process exited with code 0");
    expect(asked.ran()).toBe("/accounts/work");
    expect(sdk.calls.at(-1)!.options.settings).toMatchObject({ disableAllHooks: true, customHeadersHelper: "", env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com", ANTHROPIC_CUSTOM_HEADERS: "", CLAUDE_CONFIG_DIR: "/accounts/work", CLAUDE_SECURESTORAGE_CONFIG_DIR: "/accounts/work" } });
    const other = await run("you@example.com");
    expect(other.failed).toMatch(/Someone else/);
  });

  it("ends its process when it's stopped", async () => {
    const { abort, pids, done } = start({ hang: true });
    await vi.waitFor(() => expect(pids).toHaveLength(1));
    expect(isAlive(pids[0]!)).toBe(true);
    abort.abort();
    await expect(done).rejects.toThrow();
    expect(isAlive(pids[0]!)).toBe(false);
  });

  it("says why Claude Code exited, even if it exits before that was read", async () => {
    const { done } = start({ crash: "process.stderr.write('bad flag'); process.exitCode = 2" });
    await expect(done).rejects.toThrow("Claude Code process exited with code 2. stderr: bad flag");
  });

  it("doesn't wait for a process that couldn't start", async () => {
    const { abort, done } = start({ hang: true, command: "/not/there" });
    // Not in the same tick, when Node would signal this process's own group instead.
    await new Promise(setImmediate);
    abort.abort();
    await expect(done).rejects.toThrow();
  });

  it("is who answers for Claude's threads, and not for Codex's", async () => {
    Object.assign(sdk, { hang: false, messages: [], command: process.execPath, crash: undefined });
    const request: SideRequest = { provider: "claude", cwd: tempDir(), sessionId: "original", model: null, effort: "low", prompt: "hi" };
    const { length } = sdk.calls;
    const hooks = { signal: new AbortController().signal, onEvent: () => {}, track: undefined };
    await askSide(request, hooks);
    expect(sdk.calls).toHaveLength(length + 1);
    // A stand-in for Codex that says how it was started, and leaves.
    const codex = join(request.cwd, "codex");
    writeFileSync(codex, `#!/bin/sh\necho "$1" > "${join(request.cwd, "args")}"\n`, { mode: 0o755 });
    vi.stubEnv("NIMIS_CODEX", codex);
    onTestFinished(() => void vi.unstubAllEnvs());
    await expect(askSide({ ...request, provider: "codex" }, hooks)).rejects.toThrow();
    expect(readFileSync(join(request.cwd, "args"), "utf8")).toBe("app-server\n");
    expect(sdk.calls).toHaveLength(length + 1);
  });
});
