import { describe, expect, it } from "vitest";
import { browserOpenedItself, fitPanels, type PanelAction, type PanelState, panelActionLabel, panelLayout, showPanel, togglePanel } from "./panelLayout";

const closed: PanelState = { changesOpen: false, browserOpen: false, sideChatOpen: false, agentOpen: false, changes: "side", browser: "side", sideChat: "side", agent: "side", tab: "chat" };

describe("panelLayout", () => {
  it("shows only the chat when no panel is open", () => {
    expect(panelLayout(closed)).toEqual({ tabs: ["chat"], shown: "chat", side: null });
  });

  it("puts an open side panel beside the chat, the browser over the changes", () => {
    expect(panelLayout({ ...closed, changesOpen: true })).toEqual({ tabs: ["chat"], shown: "chat", side: "changes" });
    expect(panelLayout({ ...closed, changesOpen: true, browserOpen: true })).toEqual({ tabs: ["chat"], shown: "chat", side: "browser" });
  });

  it("puts a sub-agent beside the chat over the changes, but under the browser", () => {
    expect(panelLayout({ ...closed, changesOpen: true, agentOpen: true })).toEqual({ tabs: ["chat"], shown: "chat", side: "agent" });
    expect(panelLayout({ ...closed, browserOpen: true, agentOpen: true })).toEqual({ tabs: ["chat"], shown: "chat", side: "browser" });
  });

  it("keeps a side chat beside the chat over the others, even when the browser opens by itself", () => {
    const open = { ...closed, changesOpen: true, agentOpen: true, sideChatOpen: true };
    expect(panelLayout(open).side).toBe("sideChat");
    const withBrowser = { ...open, browserOpen: true };
    expect(panelLayout(withBrowser).side).toBe("sideChat");
    // The browser is there once it's asked for.
    const { action, change } = togglePanel(withBrowser, "browser");
    expect(action).toBe("show");
    expect(panelLayout({ ...withBrowser, ...change }).side).toBe("browser");
    expect(panelLayout({ ...open, sideChat: "tab", tab: "sideChat" })).toEqual({ tabs: ["chat", "sideChat"], shown: "sideChat", side: null });
  });

  it("gives each open panel placed in a tab a tab of its own, in a fixed order", () => {
    const both = { ...closed, changesOpen: true, browserOpen: true, changes: "tab", browser: "tab" } as const;
    expect(panelLayout({ ...both, tab: "browser" })).toEqual({ tabs: ["chat", "changes", "browser"], shown: "browser", side: null });
    const all = { ...both, agentOpen: true, agent: "tab" } as const;
    expect(panelLayout({ ...all, tab: "agent" })).toEqual({ tabs: ["chat", "changes", "browser", "agent"], shown: "agent", side: null });
  });

  it("keeps a side panel beside the chat while another panel has a tab, and hides it on that tab", () => {
    const mixed = { ...closed, changesOpen: true, browserOpen: true, browser: "tab" } as const;
    expect(panelLayout(mixed)).toEqual({ tabs: ["chat", "browser"], shown: "chat", side: "changes" });
    expect(panelLayout({ ...mixed, tab: "browser" })).toEqual({ tabs: ["chat", "browser"], shown: "browser", side: null });
  });

  it("falls back to the chat when the shown tab's panel closes or moves beside the chat", () => {
    expect(panelLayout({ ...closed, browser: "tab", tab: "browser" }).shown).toBe("chat");
    expect(panelLayout({ ...closed, browserOpen: true, tab: "browser" })).toEqual({ tabs: ["chat"], shown: "chat", side: "browser" });
  });
});

describe("showPanel", () => {
  it("opens a panel beside the chat, hiding the other one there and going back to the chat", () => {
    const s: PanelState = { ...closed, browserOpen: true, tab: "chat" };
    expect(showPanel(s, "changes", true)).toEqual({ changesOpen: true, browserOpen: false, tab: "chat" });
  });

  it("hides every other panel beside the chat when a sub-agent opens there", () => {
    const s: PanelState = { ...closed, changesOpen: true, browserOpen: true };
    expect(showPanel(s, "agent", true)).toEqual({ agentOpen: true, changesOpen: false, browserOpen: false, tab: "chat" });
  });

  it("leaves the other panel open when either of them is in a tab", () => {
    expect(showPanel({ ...closed, changesOpen: true, changes: "tab" }, "browser", true)).toEqual({ browserOpen: true, tab: "chat" });
    expect(showPanel({ ...closed, browserOpen: true, browser: "tab", tab: "browser" }, "changes", true)).toEqual({ changesOpen: true, tab: "chat" });
  });

  it("goes to a panel's tab when it opens in one", () => {
    expect(showPanel({ ...closed, browser: "tab" }, "browser", true)).toEqual({ browserOpen: true, tab: "browser" });
  });

  it("goes back to the chat when the shown tab's panel closes, so it doesn't return when the panel reopens", () => {
    const s: PanelState = { ...closed, browserOpen: true, browser: "tab", tab: "browser" };
    const closedTab = { ...s, ...showPanel(s, "browser", false) };
    expect(closedTab).toMatchObject({ browserOpen: false, tab: "chat" });
    // Claude opens a page later: its tab comes back, but the chat stays on screen.
    expect(panelLayout({ ...closedTab, browserOpen: true })).toEqual({ tabs: ["chat", "browser"], shown: "chat", side: null });
  });

  it("leaves the picked tab alone when another panel closes", () => {
    expect(showPanel({ ...closed, browserOpen: true, browser: "tab", tab: "browser" }, "changes", false)).toEqual({ changesOpen: false });
  });
});

describe("togglePanel", () => {
  it("goes to a panel's tab when it's open in one that isn't shown, rather than closing it", () => {
    expect(togglePanel({ ...closed, browserOpen: true, browser: "tab" }, "browser")).toEqual({ action: "go to tab", change: { tab: "browser" } });
  });

  it("hides a panel that's on screen, in its tab or beside the chat, and shows one that's closed", () => {
    expect(togglePanel({ ...closed, browserOpen: true, browser: "tab", tab: "browser" }, "browser")).toEqual({ action: "hide", change: { browserOpen: false, tab: "chat" } });
    expect(togglePanel({ ...closed, changesOpen: true }, "changes")).toEqual({ action: "hide", change: { changesOpen: false } });
    expect(togglePanel(closed, "browser")).toEqual({ action: "show", change: { browserOpen: true, tab: "chat" } });
  });

  it("shows a panel open beside the chat while another panel's tab hides it, rather than closing it out of sight", () => {
    const s: PanelState = { ...closed, changesOpen: true, browserOpen: true, browser: "tab", tab: "browser" };
    expect(togglePanel(s, "changes")).toEqual({ action: "show", change: { tab: "chat" } });
    expect(panelLayout({ ...s, tab: "chat" }).side).toBe("changes");
  });
});

describe("panelActionLabel", () => {
  it("names what the toggle does", () => {
    expect(["show", "hide", "go to tab"].map((a) => panelActionLabel(a as PanelAction, "browser"))).toEqual(["Show browser", "Hide browser", "Go to the browser tab"]);
  });
});

describe("without room beside the chat", () => {
  const open: PanelState = { ...closed, changesOpen: true, browserOpen: true, tab: "changes" };

  it("puts every open panel in a tab, whatever the user chose", () => {
    expect(panelLayout(fitPanels({ ...open, sideChatOpen: true, agentOpen: true }, true))).toEqual({ tabs: ["chat", "changes", "browser", "sideChat", "agent"], shown: "changes", side: null });
    expect(fitPanels(open, false)).toEqual(open);
  });

  it("keeps the changes open when the browser is open too, as when coming back to the thread", () => {
    // The first render, before the view is measured: they look like they're beside the chat.
    expect(browserOpenedItself(fitPanels(open, false), false)).toEqual({});
    expect(browserOpenedItself(fitPanels(open, true), true).changesOpen).toBeUndefined();
  });

  it("hides the changes under the browser where both are beside the chat, leaving the tab alone", () => {
    expect(browserOpenedItself(fitPanels(open, false), true)).toEqual({ changesOpen: false });
  });
});
