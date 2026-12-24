// The app's keyboard shortcuts. Kept free of React so they can be tested.

/** What each shortcut does. */
export type Shortcut = "palette" | "dashboard" | "new-thread" | "settings" | "sidebar";

/** Each shortcut's key, pressed with ⌘ on a Mac and Ctrl elsewhere. */
const KEYS: Record<Shortcut, string> = {
  palette: "k",
  dashboard: "d",
  "new-thread": "n",
  settings: ",",
  sidebar: "b",
};

/** The parts of a keydown event that pick a shortcut. */
export interface ShortcutKey {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
}

export const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

/**
 * The shortcut a key press is, if any: its key with ⌘ (Ctrl when not on a Mac) and no other modifier.
 * On a Mac, Ctrl+K and the like are left alone: text fields use them to edit.
 */
export function shortcutFor(e: ShortcutKey, mac = isMac): Shortcut | null {
  if (e.isComposing || e.shiftKey || e.altKey) return null;
  if (mac ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey) return null;
  const key = e.key.toLowerCase();
  return (Object.keys(KEYS) as Shortcut[]).find((s) => KEYS[s] === key) ?? null;
}

/** How a shortcut is written next to its command: "⌘K", or "Ctrl+K" when not on a Mac. */
export function shortcutLabel(shortcut: Shortcut, mac = isMac): string {
  const key = KEYS[shortcut].toUpperCase();
  return mac ? `⌘${key}` : `Ctrl+${key}`;
}
