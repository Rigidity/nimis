import { describe, expect, it, vi } from "vitest";

const readers = vi.hoisted(() => ({ claude: vi.fn(async () => null), codex: vi.fn(async () => null) }));
vi.mock("./claude/usageReader", () => ({ readClaudeUsage: readers.claude }));
vi.mock("./codex/usageReader", () => ({ readCodexUsage: readers.codex }));

// The test setup file already loaded the real modules through the test helpers.
vi.resetModules();
const { readPlanUsage } = await import("./providers");
const { REAL_BACKEND_OPTIONS } = await import("./backendService");

describe("readPlanUsage", () => {
  it("reads each provider's usage with its own reader", async () => {
    const signal = new AbortController().signal;
    await readPlanUsage("claude", signal);
    expect(readers.claude).toHaveBeenCalledWith(signal);
    expect(readers.codex).not.toHaveBeenCalled();
    await readPlanUsage("codex", signal);
    expect(readers.codex).toHaveBeenCalledWith(signal);
  });

  it("is what the real app reads usage with", () => {
    expect(REAL_BACKEND_OPTIONS.usageReader).toBe(readPlanUsage);
  });
});
