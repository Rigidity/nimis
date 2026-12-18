import { tmpdir } from "node:os";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { UsageWindow } from "@shared/types";
import type { PlanUsageReport } from "../usageRefresh";

/** The windows Claude Code's usage answer shares, by name, with its rate_limit_event reports. */
const WINDOWS = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"] as const;

type Reading = { utilization?: unknown; utilization_precise?: unknown; resets_at?: unknown } | null | undefined;

/**
 * The plan usage in Claude Code's answer to its usage request (the data behind /usage). Utilization
 * there is a percentage; nimis keeps a share from 0 to 1. Null when the login has no plan limits
 * (an API key) or the answer has no window nimis knows.
 */
export function claudeUsageReport(answer: unknown): PlanUsageReport | null {
  if (typeof answer !== "object" || answer === null) return null;
  const { rate_limits_available: available, rate_limits: limits } = answer as { rate_limits_available?: unknown; rate_limits?: Record<string, Reading> | null };
  if (available !== true || typeof limits !== "object" || limits === null) return null;
  const windows: UsageWindow[] = [];
  for (const id of WINDOWS) {
    const reading = limits[id];
    if (typeof reading !== "object" || reading === null) continue;
    const { utilization, utilization_precise: precise } = reading;
    if (typeof utilization !== "number" || !Number.isFinite(utilization)) continue;
    // The rounded figure tells whether the limit is reached; the precise one is closer otherwise.
    const reached = utilization >= 100;
    const percent = !reached && typeof precise === "number" && Number.isFinite(precise) ? precise : utilization;
    const resets = typeof reading.resets_at === "string" ? Date.parse(reading.resets_at) : NaN;
    windows.push({ id, utilization: Math.min(Math.max(percent / 100, 0), 1), resetsAt: Number.isFinite(resets) ? resets : null, status: reached ? "rejected" : "allowed" });
  }
  // Only the windows it lists: one it leaves out is unknown, not gone.
  return windows.length ? { windows, complete: false } : null;
}

/**
 * The plan's limits as Claude Code reads them now, without a turn: a session that is never sent a
 * message answers the usage request and is closed. It signs in as threads do (user settings only),
 * spends nothing and saves no session.
 */
export async function readClaudeUsage(signal: AbortSignal): Promise<PlanUsageReport | null> {
  signal.throwIfAborted();
  const abortController = new AbortController();
  const abort = () => abortController.abort();
  signal.addEventListener("abort", abort, { once: true });
  let release!: () => void;
  const done = new Promise<void>((resolve) => (release = resolve));
  // Streaming input keeps the session open for the request; it never sends a message.
  async function* noMessages(): AsyncGenerator<never> {
    await done;
  }
  const q = query({
    prompt: noMessages(),
    options: {
      tools: [],
      mcpServers: {},
      strictMcpConfig: true,
      settingSources: ["user"],
      settings: { disableAllHooks: true },
      persistSession: false,
      cwd: tmpdir(),
      abortController,
    },
  });
  try {
    const cancelled = new Promise<never>((_, reject) => abortController.signal.addEventListener("abort", () => reject(new Error("Reading Claude usage was cancelled.")), { once: true }));
    cancelled.catch(() => {});
    const answer = await Promise.race([q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), cancelled]);
    return claudeUsageReport(answer);
  } finally {
    signal.removeEventListener("abort", abort);
    release();
    q.close();
  }
}
