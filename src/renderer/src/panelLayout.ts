// Where a thread's changes and browser show: in a panel beside the chat, or full size in a tab of
// their own, which the thread's header switches between (Chat, Changes, Browser).

import { useState } from "react";

export type PanelId = "changes" | "browser";
/** Beside the chat, or in a tab of its own. */
export type Placement = "side" | "tab";
export type ThreadTab = "chat" | PanelId;

const PLACEMENT_KEY: Record<PanelId, string> = { changes: "nimis.changesPlacement", browser: "nimis.browserPlacement" };

/** Where the panel opens, the user's choice from last time, kept across threads and restarts. */
export function usePanelPlacement(panel: PanelId) {
  const [placement, setState] = useState<Placement>(() => (localStorage.getItem(PLACEMENT_KEY[panel]) === "tab" ? "tab" : "side"));
  const setPlacement = (value: Placement) => {
    localStorage.setItem(PLACEMENT_KEY[panel], value);
    setState(value);
  };
  return [placement, setPlacement] as const;
}

/** The tab each thread shows, kept while the app runs so switching threads doesn't lose it. */
const shownTabs = new Map<string, ThreadTab>();

/** The tab the thread shows. ThreadView is keyed by thread, so the id never changes under it. */
export function useThreadTab(threadId: string) {
  const [tab, setState] = useState<ThreadTab>(() => shownTabs.get(threadId) ?? "chat");
  const setTab = (value: ThreadTab) => {
    if (value === "chat") shownTabs.delete(threadId);
    else shownTabs.set(threadId, value);
    setState(value);
  };
  return [tab, setTab] as const;
}

export interface PanelState {
  changesOpen: boolean;
  browserOpen: boolean;
  changes: Placement;
  browser: Placement;
  /** The tab the user last picked. */
  tab: ThreadTab;
}

/**
 * The thread's tabs (Chat, then each open panel that's in a tab), the one on screen, and the panel
 * beside the chat, if any. A tab whose panel has closed falls back to the chat. Only one panel sits
 * beside the chat, so it keeps its room; the browser wins, as it's the one that opens by itself.
 */
export function panelLayout(s: PanelState): { tabs: ThreadTab[]; shown: ThreadTab; side: PanelId | null } {
  const tabs: ThreadTab[] = ["chat"];
  if (s.changesOpen && s.changes === "tab") tabs.push("changes");
  if (s.browserOpen && s.browser === "tab") tabs.push("browser");
  const shown = tabs.includes(s.tab) ? s.tab : "chat";
  let side: PanelId | null = null;
  if (shown === "chat") {
    if (s.browserOpen && s.browser === "side") side = "browser";
    else if (s.changesOpen && s.changes === "side") side = "changes";
  }
  return { tabs, shown, side };
}
