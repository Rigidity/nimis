// Where a thread's changes, browser, side chat and open sub-agent show: in a panel beside the chat, or
// full size in a tab of their own, which the thread's header switches between (Chat, Changes, Browser,
// Side chat, Sub-agent).

import { useState } from "react";

export type PanelId = "changes" | "browser" | "sideChat" | "agent";
/** Beside the chat, or in a tab of its own. */
export type Placement = "side" | "tab";
export type ThreadTab = "chat" | PanelId;

const PLACEMENT_KEY: Record<PanelId, string> = { changes: "nimis.changesPlacement", browser: "nimis.browserPlacement", sideChat: "nimis.sideChatPlacement", agent: "nimis.agentPlacement" };
/** The order their tabs come in. */
const TAB_ORDER: PanelId[] = ["changes", "browser", "sideChat", "agent"];
/**
 * Which one sits beside the chat when several could. The browser opens by itself, so it goes over the
 * others, but not over a side chat: a question may be half typed there.
 */
const SIDE_ORDER: PanelId[] = ["sideChat", "browser", "agent", "changes"];

/** Where the panel opens, the user's choice from last time, kept across threads and restarts. */
export function usePanelPlacement(panel: PanelId) {
  const [placement, setState] = useState<Placement>(() => (localStorage.getItem(PLACEMENT_KEY[panel]) === "tab" ? "tab" : "side"));
  const setPlacement = (value: Placement) => {
    localStorage.setItem(PLACEMENT_KEY[panel], value);
    setState(value);
  };
  return [placement, setPlacement] as const;
}

/** Threads whose changes or side chat are open, kept while the app runs so switching threads doesn't lose them. */
const openPanels = { changes: new Set<string>(), sideChat: new Set<string>() };

/** Whether the thread's panel is open. ThreadView is keyed by thread, so the id never changes under it. */
export function usePanelOpen(panel: keyof typeof openPanels, threadId: string) {
  const [open, setState] = useState(() => openPanels[panel].has(threadId));
  const setOpen = (value: boolean) => {
    if (value) openPanels[panel].add(threadId);
    else openPanels[panel].delete(threadId);
    setState(value);
  };
  return [open, setOpen] as const;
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
  sideChatOpen: boolean;
  /** Whether a sub-agent's chat is open. */
  agentOpen: boolean;
  changes: Placement;
  browser: Placement;
  sideChat: Placement;
  agent: Placement;
  /** The tab the user last picked. */
  tab: ThreadTab;
}

/** The panels as they show: all in tabs without room beside the chat (see useNoRoomBeside), whatever the user chose. */
export function fitPanels(chosen: PanelState, noRoomBeside: boolean): PanelState {
  return noRoomBeside ? { ...chosen, changes: "tab", browser: "tab", sideChat: "tab", agent: "tab" } : chosen;
}

/**
 * The thread's tabs (Chat, then each open panel that's in a tab), the one on screen, and the panel
 * beside the chat, if any. A tab whose panel has closed falls back to the chat. Only one panel sits
 * beside the chat, so it keeps its room (see SIDE_ORDER).
 */
export function panelLayout(s: PanelState): { tabs: ThreadTab[]; shown: ThreadTab; side: PanelId | null } {
  const tabs: ThreadTab[] = ["chat", ...TAB_ORDER.filter((p) => s[OPEN_KEY[p]] && s[p] === "tab")];
  const shown = tabs.includes(s.tab) ? s.tab : "chat";
  const side = shown === "chat" ? (SIDE_ORDER.find((p) => s[OPEN_KEY[p]] && s[p] === "side") ?? null) : null;
  return { tabs, shown, side };
}

/** What a change to the panels sets: whether each is open, and the tab to show. */
export interface PanelChange {
  changesOpen?: boolean;
  browserOpen?: boolean;
  sideChatOpen?: boolean;
  agentOpen?: boolean;
  tab?: ThreadTab;
}

const OPEN_KEY = { changes: "changesOpen", browser: "browserOpen", sideChat: "sideChatOpen", agent: "agentOpen" } as const;

/**
 * Opens or closes a panel. Opening one goes to where it shows (its tab, or the chat beside it) and,
 * beside the chat, hides the others there. Closing one whose tab is the one picked goes back to
 * the chat, so the tab doesn't come back on screen when the panel reopens by itself.
 */
export function showPanel(s: PanelState, panel: PanelId, open: boolean): PanelChange {
  const change: PanelChange = { [OPEN_KEY[panel]]: open };
  if (!open) {
    if (s.tab === panel) change.tab = "chat";
    return change;
  }
  if (s[panel] === "side") {
    for (const other of TAB_ORDER) if (other !== panel && s[other] === "side" && s[OPEN_KEY[other]]) change[OPEN_KEY[other]] = false;
  }
  change.tab = s[panel] === "tab" ? panel : "chat";
  return change;
}

/**
 * What the browser opening by itself (a page Claude opened) changes: beside the chat it hides the changes
 * there, as opening it would, but leaves the tab alone. Nothing before the view is measured, when panels
 * that belong in tabs look like they're beside the chat.
 */
export function browserOpenedItself(s: PanelState, measured: boolean): PanelChange {
  return measured ? { changesOpen: showPanel(s, "browser", true).changesOpen } : {};
}

/** What the header's button for a panel does, and the command palette's toggle. */
export type PanelAction = "show" | "hide" | "go to tab";

/**
 * What the header's button for a panel (and the command palette's toggle) does: hide it when it's on
 * screen; go to its tab when it's open in one that isn't shown; show it otherwise, which for one open
 * beside the chat while another tab is shown means going back to the chat.
 */
export function togglePanel(s: PanelState, panel: PanelId): { action: PanelAction; change: PanelChange } {
  const { tabs, shown, side } = panelLayout(s);
  if (shown === panel || side === panel) return { action: "hide", change: showPanel(s, panel, false) };
  if (tabs.includes(panel)) return { action: "go to tab", change: { tab: panel } };
  if (s[OPEN_KEY[panel]] && s[panel] === "side" && shown !== "chat") return { action: "show", change: { tab: "chat" } };
  return { action: "show", change: showPanel(s, panel, true) };
}

/** The label for a panel's toggle, like "Go to the browser tab". */
export function panelActionLabel(action: PanelAction, name: string): string {
  return action === "go to tab" ? `Go to the ${name} tab` : action === "hide" ? `Hide ${name}` : `Show ${name}`;
}
