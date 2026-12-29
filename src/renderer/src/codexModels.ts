import { createContext, useContext, useEffect, useState } from "react";
import { fetchThere } from "./pairedApi";
import { type ModelChoice, modelRefreshMs } from "@shared/providers";

export const CodexModels = createContext<ModelChoice[] | undefined>(undefined);
export const useCodexModels = () => useContext(CodexModels);

const pickers = new EventTarget();

export function modelPickerOpen(open: boolean) {
  if (open) pickers.dispatchEvent(new Event("open"));
}

/** One freshness deadline for all pickers in this window, including the shorter fallback retry. */
export function watchModelDiscovery(setModels: (models: ModelChoice[] | undefined) => void, read = () => window.nimis.providerStatus(true)) {
  let expires = 0;
  let disposed = false;
  async function refresh() {
    if (document.hidden || Date.now() < expires) return;
    expires = Infinity; // Focus, visibility and picker events can arrive together.
    const status = await read().catch(() => undefined);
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

/** The Codex models of this computer, or of the one a linked thread or project (`about`) is on. */
export function useModelDiscovery(enabled: boolean, about?: string) {
  const [models, setModels] = useState<ModelChoice[]>();
  useEffect(() => {
    setModels(undefined);
    if (!enabled) return;
    return about ? watchModelDiscovery(setModels, () => fetchThere(about, "providerStatus")) : watchModelDiscovery(setModels);
  }, [enabled, about]);
  return enabled ? models : undefined;
}
