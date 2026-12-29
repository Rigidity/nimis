import { tmpdir } from "node:os";
import { type Query, query } from "@anthropic-ai/claude-agent-sdk";
import type { UsageWindow } from "@shared/types";
import { accountEnv, type AccountLogin, type SignedIn } from "../accounts";
import type { PlanUsageReport } from "../runner";
import { accountSettings, claudeSignedIn, confirmClaudeAccount } from "./account";

/** The windows Claude Code's usage answer shares, by name, with its rate_limit_event reports. */
const WINDOWS = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"] as const;

type Reading = { utilization?: unknown; resets_at?: unknown } | null | undefined;

/**
 * The plan usage in Claude Code's answer to its usage request (the data behind /usage). Utilization
 * there is a percentage; nimis keeps a share from 0 to 1. The whole-point figure is used, not
 * `utilization_precise`: sessions' reports are whole points, and usage would seem to rise and fall by
 * up to a point as the two alternated.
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
 * Asks Claude Code something without a turn: a session that is never sent a message answers `request` and
 * is closed. It signs in as threads do (user settings only), spends nothing and saves no session. `home` is
 * the folder of an added account.
 */
async function askIdle<T>(signal: AbortSignal, home: string | null, request: (q: Query) => Promise<T>): Promise<T> {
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
      settings: { disableAllHooks: true, ...accountSettings(home === null ? undefined : { home }) },
      persistSession: false,
      cwd: tmpdir(),
      ...(home !== null && { env: { ...process.env, ...accountEnv({ provider: "claude", home }) } }),
    },
  });
  let cancel!: () => void;
  const cancelled = new Promise<never>((_, reject) => (cancel = () => reject(signal.reason)));
  cancelled.catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([request(q), cancelled]);
  } finally {
    signal.removeEventListener("abort", cancel);
    release();
    q.close();
  }
}

/** The plan's limits as Claude Code reads them now, on the added account `login` or the existing sign-in. */
export function readClaudeUsage(signal: AbortSignal, login?: AccountLogin): Promise<PlanUsageReport | null> {
  return askIdle(signal, login?.home ?? null, async (q) => {
    if (login) await confirmClaudeAccount(q, login);
    return claudeUsageReport(await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }));
  });
}

/** Who Claude Code is signed in as: in `home`, or as the existing sign-in. */
export function readClaudeSignIn(home: string | null, signal: AbortSignal): Promise<SignedIn> {
  return askIdle(signal, home, async (q) => claudeSignedIn(await q.accountInfo()));
}
