import { describe, expect, it, vi } from "vitest";
import type { Thread } from "@shared/types";
import type { NimisMcp } from "./mcp";

// ThreadRunner is the only code that hands a thread's settings to Claude Code, so pin what it
// passes to the SDK. A stand-in session records the options and the calls it gets.
const session = vi.hoisted(() => ({
  options: undefined as Record<string, unknown> | undefined,
  applyFlagSettings: vi.fn(async () => {}),
  stopTask: vi.fn(async () => {}),
  backgroundTasks: vi.fn(async () => true),
}));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: ({ options }: { options: Record<string, unknown> }) => {
    session.options = options;
    let close!: () => void;
    const closed = new Promise<void>((resolve) => (close = resolve));
    return {
      async *[Symbol.asyncIterator]() {
        await closed;
      },
      applyFlagSettings: session.applyFlagSettings,
      stopTask: session.stopTask,
      backgroundTasks: session.backgroundTasks,
      close,
    };
  },
}));

// The test setup file already loaded the backend (and the real SDK) through the test helpers.
vi.resetModules();
const { isSafetyCheck, ThreadRunner } = await import("./runner");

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
  model: "claude-opus-5-5",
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
};

describe("ThreadRunner", () => {
  it("starts the session at the thread's model and effort, and changes a live session's effort", async () => {
    const server = { type: "sdk", name: "nimis" } as unknown as ReturnType<NimisMcp["server"]>;
    const nimis: NimisMcp = { server: vi.fn(() => server), call: async () => ({ content: [] }) };
    const runner = new ThreadRunner(thread, { onMessage: () => {}, requestApproval: async () => ({ behavior: "deny", message: "" }), onExit: () => {}, nimis });
    expect(session.options).toMatchObject({ model: "claude-opus-5-5", effort: "high", permissionMode: "default" });
    // nimis's own tools are served to the session, from a server made for it.
    expect(session.options?.mcpServers).toEqual({ nimis: server });
    expect(nimis.server).toHaveBeenCalledTimes(1);

    await runner.setEffort("low");
    expect(session.applyFlagSettings).toHaveBeenCalledWith({ effortLevel: "low" });
    await runner.stop();
  });

  it("forwards sub-agents' whole chat, their controls, and which sub-agent asks for approval", async () => {
    const requestApproval = vi.fn(async () => ({ behavior: "allow" as const, updatedInput: {} }));
    const nimis: NimisMcp = { server: vi.fn(() => ({}) as unknown as ReturnType<NimisMcp["server"]>), call: async () => ({ content: [] }) };
    const runner = new ThreadRunner(thread, { onMessage: () => {}, requestApproval, onExit: () => {}, nimis });
    expect(session.options).toMatchObject({ forwardSubagentText: true });

    const canUseTool = session.options!.canUseTool as (name: string, input: unknown, options: Record<string, unknown>) => Promise<unknown>;
    const signal = new AbortController().signal;
    await canUseTool("Bash", { command: "ls" }, { signal, toolUseID: "toolu_1", agentID: "task_1", decisionReason: "asks" });
    expect(requestApproval).toHaveBeenCalledWith("Bash", { command: "ls" }, "toolu_1", "asks", signal, "task_1", false);
    await canUseTool("Bash", { command: "rm -rf x" }, { signal, toolUseID: "toolu_3", decisionReason: "dangerous rm", decisionReasonType: "safetyCheck" });
    expect(requestApproval).toHaveBeenLastCalledWith("Bash", { command: "rm -rf x" }, "toolu_3", "dangerous rm", signal, undefined, true);

    await runner.stopTask("task_1");
    expect(session.stopTask).toHaveBeenCalledWith("task_1");
    expect(await runner.backgroundTask("toolu_2")).toBe(true);
    expect(session.backgroundTasks).toHaveBeenCalledWith("toolu_2");
    await runner.stop();
  });
});

describe("isSafetyCheck", () => {
  it("is true only for a plain safety check", () => {
    expect(isSafetyCheck({ decisionReasonType: "safetyCheck" })).toBe(true);
    // The user's own ask rules and hooks, compound commands, and questions for the user still ask.
    expect(isSafetyCheck({ decisionReasonType: "rule" })).toBe(false);
    expect(isSafetyCheck({ decisionReasonType: "hook" })).toBe(false);
    // A compound command counts when its reason is a nested safety check's warning, and not without one.
    expect(isSafetyCheck({ decisionReasonType: "subcommandResults", decisionReason: "Dangerous rm in cd x && rm -rf y" })).toBe(true);
    expect(isSafetyCheck({ decisionReasonType: "subcommandResults" })).toBe(false);
    expect(isSafetyCheck({ decisionReasonType: "subcommandResults", decisionReason: " " })).toBe(false);
    expect(isSafetyCheck({ decisionReasonType: "subcommandResults", decisionReason: "warning", askRuleSource: "userSettings" })).toBe(false);
    expect(isSafetyCheck({ decisionReasonType: "safetyCheck", matchedAskRule: { source: "userSettings", toolName: "Bash" } })).toBe(false);
    expect(isSafetyCheck({ decisionReasonType: "safetyCheck", requiresUserInteraction: true })).toBe(false);
    // An older CLI that doesn't say why.
    expect(isSafetyCheck({})).toBe(false);
  });
});
