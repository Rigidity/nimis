import { tmpdir } from "node:os";
import { accountEnv, type AccountLogin, type SignedIn } from "../accounts";
import { codexSignedIn, confirmCodexAccount } from "./account";
import { initialLimitReport, isObj, type Json } from "./events";
import { CodexConnection, processTransport, type TransportFactory } from "./rpc";
import type { PlanUsageReport } from "../runner";

/** Asks a short-lived app server something, with no thread and no turn. `home` is the folder of an added account. */
async function askIdle<T>(signal: AbortSignal, transport: TransportFactory, home: string | null, request: (conn: CodexConnection, server: Record<string, unknown>) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const conn = new CodexConnection(transport(tmpdir(), undefined, undefined, home === null ? {} : accountEnv({ provider: "codex", home })));
  // Closing fails whatever request is waiting.
  const abort = () => void conn.close().catch(() => {});
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await request(conn, await conn.initialize());
  } catch (error) {
    throw signal.aborted ? signal.reason : error;
  } finally {
    signal.removeEventListener("abort", abort);
    await conn.close().catch(() => {});
  }
}

/** The plan's limits as Codex reads them now, on the added account `login` or the existing sign-in. Null when it reports none. */
export function readCodexUsage(signal: AbortSignal, transport: TransportFactory = processTransport, login?: AccountLogin): Promise<PlanUsageReport | null> {
  return askIdle(signal, transport, login?.home ?? null, async (conn, server) => {
    await confirmCodexAccount(conn, server, login);
    const readAt = Date.now();
    const response = await conn.request<Json>("account/rateLimits/read");
    return isObj(response) ? initialLimitReport(response, readAt) : null;
  });
}

/** Who Codex is signed in as: in `home`, or as the existing sign-in. */
export function readCodexSignIn(home: string | null, signal: AbortSignal, transport: TransportFactory = processTransport): Promise<SignedIn> {
  return askIdle(signal, transport, home, (conn, server) => codexSignedIn(conn, server, home));
}
