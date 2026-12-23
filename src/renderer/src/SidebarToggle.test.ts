import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "./components/ui/tooltip";
import { loadSidebarHidden, saveSidebarHidden, SIDEBAR_HIDDEN_KEY, sidebarProps, SidebarToggle, useSidebarHidden } from "./SidebarToggle";

function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
}
const broken = () => { throw new Error("denied"); };

describe("the saved state", () => {
  it("is kept only while hidden, and shows the sidebar when there's none", () => {
    const storage = memoryStorage();
    expect(loadSidebarHidden(storage)).toBe(false);
    saveSidebarHidden(storage, true);
    expect(loadSidebarHidden(storage)).toBe(true);
    saveSidebarHidden(storage, false);
    expect(storage.items.size).toBe(0);
  });

  it("shows the sidebar when storage can't be used", () => {
    expect(loadSidebarHidden({ getItem: broken })).toBe(false);
    expect(() => saveSidebarHidden({ setItem: broken, removeItem: broken }, true)).not.toThrow();
  });
});

describe("useSidebarHidden", () => {
  let storage: ReturnType<typeof memoryStorage>;
  let inSidebar: boolean;
  beforeEach(() => {
    storage = memoryStorage();
    inSidebar = false;
    const body = {};
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("document", { body, activeElement: { closest: () => null }, getElementById: (id: string) => (id === "sidebar" ? { contains: () => inSidebar } : null) });
  });
  afterEach(() => vi.unstubAllGlobals());

  /** The hook as a window opened now would have it. */
  function open(narrow = false) {
    let result!: ReturnType<typeof useSidebarHidden>;
    renderToStaticMarkup(createElement(() => {
      result = useSidebarHidden(narrow);
      return null;
    }));
    const focus = vi.fn();
    result.button.current = { focus } as unknown as HTMLButtonElement;
    return { ...result, focus };
  }

  it("hides and shows the sidebar across restarts", () => {
    expect(open().hidden).toBe(false);
    open().toggle();
    expect(open().hidden).toBe(true);
    open().toggle();
    expect(open().hidden).toBe(false);
  });

  it("never hides it on a phone, nor changes what's saved for a wider window", () => {
    storage.setItem(SIDEBAR_HIDDEN_KEY, "true");
    const phone = open(true);
    expect(phone.hidden).toBe(false);
    phone.toggle();
    expect(open().hidden).toBe(true);
  });

  it("moves focus to the button only when hiding would lose it", () => {
    const outside = open();
    outside.toggle();
    expect(outside.focus).not.toHaveBeenCalled();
    storage.items.clear();
    inSidebar = true;
    const inside = open();
    inside.toggle();
    expect(inside.focus).toHaveBeenCalledOnce();
  });

  it("takes the focus from a closing palette only when nothing else gets it back", () => {
    vi.useFakeTimers();
    try {
      for (const [returned, times] of [[false, 1], [true, 0]] as const) {
        storage.items.clear();
        const page = document as unknown as { body: unknown; activeElement: unknown };
        page.activeElement = { closest: () => ({}) };
        const { toggle, focus } = open();
        toggle();
        page.activeElement = returned ? {} : page.body;
        vi.runAllTimers();
        expect(focus).toHaveBeenCalledTimes(times);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("sidebarProps", () => {
  it("moves a hidden sidebar out of view and out of the tab order, at its own width", () => {
    expect(sidebarProps(false, 350)).toEqual({ id: "sidebar", className: undefined, style: { width: 350, marginLeft: undefined } });
    expect(sidebarProps(true, 350)).toEqual({ id: "sidebar", className: "invisible", style: { width: 350, marginLeft: -350 } });
  });
});

describe("SidebarToggle", () => {
  const html = (hidden: boolean, linkedNeeds = 0, mac = true) =>
    renderToStaticMarkup(createElement(TooltipProvider, null,
      createElement(SidebarToggle, { sidebar: { hidden, toggle: vi.fn(), button: { current: null } }, linkedNeeds, mac })));

  it("says whether the sidebar is showing", () => {
    expect(html(false)).toMatch(/aria-label="Sidebar" aria-expanded="true" aria-controls="sidebar"/);
    expect(html(true)).toMatch(/aria-label="Sidebar" aria-expanded="false"/);
  });

  it("marks what waits on linked devices only while the sidebar is hidden", () => {
    expect(html(true, 2)).toContain('aria-label="Sidebar, 2 updates on linked devices"');
    expect(html(true, 2)).toContain("bg-info");
    expect(html(false, 2)).not.toContain("bg-info");
    expect(html(true, 0)).not.toContain("bg-info");
  });

  it("clears the window's controls on a Mac", () => {
    expect(html(true, 0, true)).toContain("ml-20");
    expect(html(true, 0, false)).not.toContain("ml-20");
  });
});
