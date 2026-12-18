import { tmpdir } from "node:os";
import { initialLimitReport, isObj, type Json } from "./events";
import { CodexConnection, processTransport, type TransportFactory } from "./rpc";
import type { PlanUsageReport } from "../usageRefresh";

/**
 * The plan's limits as Codex's app server reads them now, with no thread and no turn: a short-lived
 * app server answers account/rateLimits/read and is closed again. Null when it reports no limits.
 */
export async function readCodexUsage(signal: AbortSignal, transport: TransportFactory = processTransport): Promise<PlanUsageReport | null> {
  signal.throwIfAborted();
  const conn = new CodexConnection(transport(tmpdir()));
  let abort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(new Error("Reading Codex usage was cancelled."));
    signal.addEventListener("abort", abort, { once: true });
  });
  aborted.catch(() => {});
  try {
    const read = async () => {
      await conn.initialize();
      const readAt = Date.now();
      const response = await conn.request<Json>("account/rateLimits/read");
      return isObj(response) ? initialLimitReport(response, readAt) : null;
    };
    const report = await Promise.race([read(), aborted]);
    return report ? { windows: report.windows, complete: report.complete, codex: report.codex } : null;
  } finally {
    signal.removeEventListener("abort", abort);
    await conn.close().catch(() => {});
  }
}
