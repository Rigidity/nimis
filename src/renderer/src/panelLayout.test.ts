import { describe, expect, it } from "vitest";
import { type PanelState, panelLayout } from "./panelLayout";

const closed: PanelState = { changesOpen: false, browserOpen: false, changes: "side", browser: "side", tab: "chat" };

describe("panelLayout", () => {
  it("shows only the chat when no panel is open", () => {
    expect(panelLayout(closed)).toEqual({ tabs: ["chat"], shown: "chat", side: null });
  });

  it("puts an open side panel beside the chat, the browser over the changes", () => {
    expect(panelLayout({ ...closed, changesOpen: true })).toEqual({ tabs: ["chat"], shown: "chat", side: "changes" });
    expect(panelLayout({ ...closed, changesOpen: true, browserOpen: true })).toEqual({ tabs: ["chat"], shown: "chat", side: "browser" });
  });

  it("gives each open panel placed in a tab a tab of its own, in a fixed order", () => {
    const both = { ...closed, changesOpen: true, browserOpen: true, changes: "tab", browser: "tab" } as const;
    expect(panelLayout({ ...both, tab: "browser" })).toEqual({ tabs: ["chat", "changes", "browser"], shown: "browser", side: null });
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
