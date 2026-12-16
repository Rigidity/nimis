import { createContext, useContext, useEffect, useState } from "react";
import { type ModelChoice, modelRefreshMs } from "@shared/providers";

export const CodexModels = createContext<ModelChoice[] | undefined>(undefined);
export const useCodexModels = () => useContext(CodexModels);

const pickers = new EventTarget();

export function modelPickerOpen(open: boolean) {
  if (open) pickers.dispatchEvent(new Event("open"));
}

/** One freshness deadline for all pickers in this window, including the shorter fallback retry. */
export function watchModelDiscovery(setModels: (models: ModelChoice[] | undefined) => void) {
  let expires = 0;
  let disposed = false;
  async function refresh() {
    if (document.hidden || Date.now() < expires) return;
    expires = Infinity; // Focus, visibility and picker events can arrive together.
    const status = await window.nimis.providerStatus(true).catch(() => undefined);
    if (disposed) return;
    const choices = status?.find((s) => s.provider === "codex")?.models;
    expires = Date.now() + modelRefreshMs(choices);
    setModels(choices);
  }
  window.addEventListener("focus", refresh);
  document.addEventListener("visibilitychange", refresh);
  pickers.addEventListener("open", refresh);
  void refresh();
  return () => {
    disposed = true;
    window.removeEventListener("focus", refresh);
    document.removeEventListener("visibilitychange", refresh);
    pickers.removeEventListener("open", refresh);
  };
}

export function useModelDiscovery(enabled: boolean) {
  const [models, setModels] = useState<ModelChoice[]>();
  useEffect(() => {
    if (!enabled) {
      setModels(undefined);
      return;
    }
    return watchModelDiscovery(setModels);
  }, [enabled]);
  return enabled ? models : undefined;
}
