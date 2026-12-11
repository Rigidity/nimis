import { describe, expect, it, vi } from "vitest";
import type { Thread } from "@shared/types";
import type { NimisMcp } from "./mcp";

// ThreadRunner is the only code that hands a thread's settings to Claude Code, so pin what it
// passes to the SDK. A stand-in session records the options and the calls it gets.
const session = vi.hoisted(() => ({ options: undefined as Record<string, unknown> | undefined, applyFlagSettings: vi.fn(async () => {}) }));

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
      close,
    };
  },
}));

// The test setup file already loaded the backend (and the real SDK) through the test helpers.
vi.resetModules();
const { ThreadRunner } = await import("./runner");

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
});
