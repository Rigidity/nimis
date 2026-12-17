import { homedir } from "node:os";
import { type ModelChoice, modelRefreshMs, providerOfModel } from "@shared/providers";
import { isObj } from "./events";
import { CodexConnection, processTransport, type TransportFactory } from "./rpc";

/** Keep the server's family order, comparing versions numerically even across pages. */
function newestModels(rows: unknown[]): ModelChoice[] {
  const families = new Map<string, ModelChoice>();
  for (const row of rows) {
    if (!isObj(row) || row.hidden || typeof row.model !== "string") continue;
    const value = row.model.trim();
    // Saved settings have only a model id. Never offer one that would start Claude on reload.
    if (providerOfModel(value) !== "codex") continue;
    const match = /^gpt-(\d+(?:\.\d+)*)(-.*)?$/.exec(value);
    const family = match ? `gpt:${match[2] ?? ""}` : value;
    const previous = families.get(family);
    if (previous && value.localeCompare(previous.value, "en", { numeric: true }) <= 0) continue;
    const label = (typeof row.displayName === "string" && row.displayName.trim()) || value;
    families.set(family, { value, label });
  }
  return [...families.values()];
}

/** Only list models. No thread or turn, and no project-specific working directory. */
export async function listCodexModels(transport: TransportFactory = processTransport, timeoutMs = 10_000): Promise<ModelChoice[]> {
  const connection = new CodexConnection(transport(homedir()));
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function readPages() {
    await connection.initialize();
    const rows: unknown[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const page: unknown = await connection.request("model/list", { cursor, includeHidden: false });
      if (!isObj(page) || !Array.isArray(page.data)) throw new Error("Invalid Codex model list");
      rows.push(...page.data);
      if (page.nextCursor == null) break;
      if (typeof page.nextCursor !== "string" || seen.has(page.nextCursor) || seen.size >= 100) throw new Error("Invalid Codex model cursor");
      cursor = page.nextCursor;
      seen.add(cursor);
    } while (cursor);
    return newestModels(rows);
  }
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Codex model list timed out")), timeoutMs);
    });
    return await Promise.race([readPages(), timeout]);
  } finally {
    clearTimeout(timer);
    await connection.close().catch(() => {});
  }
}

/** Share one lookup across windows. Retry unavailable catalogs sooner, using static choices meanwhile. */
export function cachedCodexModels(load: () => Promise<ModelChoice[]> = listCodexModels) {
  let expires = 0;
  let cached: Promise<ModelChoice[] | undefined> | undefined;
  let choices: ModelChoice[] | undefined;
  const discover = () => {
    if (!cached || Date.now() >= expires) {
      choices = undefined;
      expires = Infinity;
      cached = load().catch(() => []).then((models) => {
        expires = Date.now() + modelRefreshMs(models);
        choices = models.length ? models : undefined;
        return choices;
      });
    }
    return cached;
  };
  return Object.assign(discover, { peek: () => Date.now() < expires ? choices : undefined });
}
