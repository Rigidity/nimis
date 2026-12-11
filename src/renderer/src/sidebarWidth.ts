/** The sidebar's width in pixels: what it starts at, and how far dragging its edge can take it. */
export const SIDEBAR_WIDTH = { default: 304, min: 220, max: 480 } as const;

/** Where the width is kept. It's layout for this window, not a preference, so it lives in the renderer's localStorage. */
export const SIDEBAR_WIDTH_KEY = "nimis.sidebarWidth";

export function clampSidebarWidth(width: number): number {
  return Math.round(Math.min(SIDEBAR_WIDTH.max, Math.max(SIDEBAR_WIDTH.min, width)));
}

/** The saved width, or the default when there's none or it can't be read. */
export function loadSidebarWidth(storage: Pick<Storage, "getItem"> | undefined): number {
  try {
    const saved = Number.parseFloat(storage?.getItem(SIDEBAR_WIDTH_KEY) ?? "");
    return Number.isFinite(saved) ? clampSidebarWidth(saved) : SIDEBAR_WIDTH.default;
  } catch {
    return SIDEBAR_WIDTH.default;
  }
}

/** Saves the width; the default is stored as no value, so a later change of default applies to it. */
export function saveSidebarWidth(storage: Pick<Storage, "setItem" | "removeItem"> | undefined, width: number): void {
  try {
    if (width === SIDEBAR_WIDTH.default) storage?.removeItem(SIDEBAR_WIDTH_KEY);
    else storage?.setItem(SIDEBAR_WIDTH_KEY, String(width));
  } catch {
    // Storage can be full or disabled; the width just won't survive a restart.
  }
}
