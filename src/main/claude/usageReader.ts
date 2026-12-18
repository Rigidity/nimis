import { tmpdir } from "node:os";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { UsageWindow } from "@shared/types";
import type { PlanUsageReport } from "../runner";

/** The windows Claude Code's usage answer shares, by name, with its rate_limit_event reports. */
const WINDOWS = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"] as const;

type Reading = { utilization?: unknown; resets_at?: unknown } | null | undefined;

/**
 * The plan usage in Claude Code's answer to its usage request (the data behind /usage). Utilization
 * there is a percentage; nimis keeps a share from 0 to 1. The whole-point figure is used, not
 * `utilization_precise`: sessions' reports are whole points, and a reading that alternated between
 * the two would look like usage falling, which starts a new period (see samePeriod in usage.ts).
 * Null when the login has no plan limits (an API key). Throws when it has them but the answer
 * lists none nimis knows: Claude Code answers so when it couldn't reach the usage endpoint.
 */
export function claudeUsageReport(answer: unknown): PlanUsageReport | null {
  if (typeof answer !== "object" || answer === null) return null;
  const { rate_limits_available: available, rate_limits: limits } = answer as { rate_limits_available?: unknown; rate_limits?: Record<string, Reading> | null };
  if (available !== true) return null;
  if (typeof limits !== "object" || limits === null) throw new Error("Claude Code couldn't get plan usage.");
  const windows: UsageWindow[] = [];
  for (const id of WINDOWS) {
    const reading = limits[id];
    if (typeof reading !== "object" || reading === null) continue;
    const { utilization } = reading;
    if (typeof utilization !== "number" || !Number.isFinite(utilization)) continue;
    const resets = typeof reading.resets_at === "string" ? Date.parse(reading.resets_at) : NaN;
    windows.push({ id, utilization: Math.min(Math.max(utilization / 100, 0), 1), resetsAt: Number.isFinite(resets) ? resets : null, status: utilization >= 100 ? "rejected" : "allowed" });
  }
  if (!windows.length) throw new Error("Claude Code's answer had no usage limit Nimis knows.");
  // Only the windows it lists: one it leaves out is unknown, not gone.
  return { windows, complete: false };
}

/**
 * The plan's limits as Claude Code reads them now, without a turn: a session that is never sent a
 * message answers the usage request and is closed. It signs in as threads do (user settings only),
 * spends nothing and saves no session.
 */
export async function readClaudeUsage(signal: AbortSignal): Promise<PlanUsageReport | null> {
  signal.throwIfAborted();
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
    },
  });
  let cancel!: () => void;
  const cancelled = new Promise<never>((_, reject) => (cancel = () => reject(signal.reason)));
  cancelled.catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const answer = await Promise.race([q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), cancelled]);
    return claudeUsageReport(answer);
  } finally {
    signal.removeEventListener("abort", cancel);
    release();
    q.close();
  }
}
