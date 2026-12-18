import { tmpdir } from "node:os";
import { beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({ usage: vi.fn(), close: vi.fn(), options: undefined as unknown, prompt: undefined as unknown }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: ({ prompt, options }: { prompt: unknown; options: unknown }) => {
    sdk.prompt = prompt;
    sdk.options = options;
    return { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: sdk.usage, close: sdk.close };
  },
}));

// The test setup file already loaded the real SDK through the test helpers.
vi.resetModules();
const { claudeUsageReport, readClaudeUsage } = await import("./usageReader");

const answer = {
  rate_limits_available: true,
  rate_limits: {
    five_hour: null,
    seven_day: { utilization: 1, utilization_precise: 0.5, resets_at: "2026-12-25T08:00:00+00:00" },
    seven_day_sonnet: { utilization: 100, utilization_precise: 99.6, resets_at: null },
    seven_day_oauth_apps: { utilization: 40, resets_at: null },
  },
};

describe("claudeUsageReport", () => {
  it("turns whole-point percentages into shares, keeping only windows nimis knows", () => {
    expect(claudeUsageReport(answer)).toEqual({
      complete: false,
      windows: [
        // Whole points, as sessions report them, not the precise 0.5.
        { id: "seven_day", utilization: 0.01, resetsAt: Date.parse("2026-12-25T08:00:00Z"), status: "allowed" },
        { id: "seven_day_sonnet", utilization: 1, resetsAt: null, status: "rejected" },
      ],
    });
  });

  it("keeps shares between 0 and 1", () => {
    const report = claudeUsageReport({ rate_limits_available: true, rate_limits: { five_hour: { utilization: -5, resets_at: null }, seven_day: { utilization: 120, resets_at: null } } });
    expect(report?.windows.map((w) => w.utilization)).toEqual([0, 1]);
  });

  it("has nothing for an API key", () => {
    expect(claudeUsageReport({ rate_limits_available: false, rate_limits: null })).toBeNull();
    expect(claudeUsageReport(null)).toBeNull();
  });

  it("fails when a plan login's answer has no limits, as when the usage endpoint couldn't be reached", () => {
    expect(() => claudeUsageReport({ rate_limits_available: true, rate_limits: null })).toThrow("couldn't get plan usage");
    expect(() => claudeUsageReport({ rate_limits_available: true, rate_limits: { five_hour: null } })).toThrow("no usage limit");
  });
});

describe("readClaudeUsage", () => {
  beforeEach(() => {
    sdk.usage.mockReset();
    sdk.close.mockReset();
  });

  it("asks a session that is sent no message, without tools or saved history, then closes it", async () => {
    sdk.usage.mockResolvedValue(answer);
    const report = await readClaudeUsage(new AbortController().signal);
    expect(report?.windows.map((w) => w.id)).toEqual(["seven_day", "seven_day_sonnet"]);
    expect(sdk.usage).toHaveBeenCalledWith({ skipBehaviors: true });
    expect(sdk.options).toMatchObject({ tools: [], mcpServers: {}, strictMcpConfig: true, settings: { disableAllHooks: true }, persistSession: false, settingSources: ["user"], cwd: tmpdir() });
    expect(sdk.close).toHaveBeenCalled();
    // The input it was given ends without a message once the read is done.
    const next = await (sdk.prompt as AsyncIterator<unknown>).next();
    expect(next.done).toBe(true);
  });

  it("gives up when cancelled, closing the session", async () => {
    sdk.usage.mockReturnValue(new Promise(() => {}));
    const abort = new AbortController();
    const reading = readClaudeUsage(abort.signal);
    abort.abort();
    await expect(reading).rejects.toThrow("aborted");
    expect(sdk.close).toHaveBeenCalled();
  });
});
