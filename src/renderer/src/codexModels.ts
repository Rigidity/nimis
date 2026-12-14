import { createContext, useContext, useEffect, useState } from "react";
import { type ModelChoice, modelRefreshMs } from "@shared/providers";

export const CodexModels = createContext<ModelChoice[] | undefined>(undefined);
export const useCodexModels = () => useContext(CodexModels);

/** Populate every picker in the background. A missing list leaves the bundled choices in place. */
export function useModelDiscovery(enabled: boolean) {
  const [models, setModels] = useState<ModelChoice[]>();
  useEffect(() => {
    if (!enabled) {
      setModels(undefined);
      return;
    }
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      const status = await window.nimis.providerStatus(true).catch(() => undefined);
      if (disposed) return;
      const choices = status?.find((s) => s.provider === "codex")?.models;
      setModels(choices);
      timer = setTimeout(refresh, modelRefreshMs(choices));
    }
    void refresh();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [enabled]);
  return enabled ? models : undefined;
}
