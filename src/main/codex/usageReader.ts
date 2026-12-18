import { tmpdir } from "node:os";
import { initialLimitReport, isObj, type Json } from "./events";
import { CodexConnection, processTransport, type TransportFactory } from "./rpc";
import type { PlanUsageReport } from "../runner";

/**
 * The plan's limits as Codex's app server reads them now, with no thread and no turn: a short-lived
 * app server answers account/rateLimits/read and is closed again. Null when it reports no limits.
 */
export async function readCodexUsage(signal: AbortSignal, transport: TransportFactory = processTransport): Promise<PlanUsageReport | null> {
  signal.throwIfAborted();
  const conn = new CodexConnection(transport(tmpdir()));
  // Closing fails whatever request is waiting.
  const abort = () => void conn.close().catch(() => {});
  signal.addEventListener("abort", abort, { once: true });
  try {
    await conn.initialize();
    const readAt = Date.now();
    const response = await conn.request<Json>("account/rateLimits/read");
    return isObj(response) ? initialLimitReport(response, readAt) : null;
  } catch (error) {
    throw signal.aborted ? new Error("Reading Codex usage was cancelled.") : error;
  } finally {
    signal.removeEventListener("abort", abort);
    await conn.close().catch(() => {});
  }
}
