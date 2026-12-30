// Going back on a phone, where the sidebar and the open view take turns filling the screen.

export interface PhoneBack {
  /** What the back button says. */
  label: "Threads" | "Settings" | "Dashboard";
  /** Where it goes: the sidebar, Settings' list of sections, or the dashboard the thread was opened from. */
  to: "sidebar" | "settings" | "dashboard";
  /**
   * Whether a swipe right goes back too. Only from a thread, the dashboard, or a section of Settings to the list of
   * them (which keeps the draft); the other forms would throw away unsaved edits.
   */
  swipe: boolean;
}

/** How the open view goes back on a phone. */
export function phoneBack(view: { kind: string; section?: string; from?: string; create?: boolean }): PhoneBack {
  if (view.kind === "settings" && view.section !== undefined) return { label: "Settings", to: "settings", swipe: true };
  if ((view.kind === "thread" || view.kind === "peer") && view.from === "dashboard") return { label: "Dashboard", to: "dashboard", swipe: true };
  return { label: "Threads", to: "sidebar", swipe: view.kind === "thread" || view.kind === "dashboard" || (view.kind === "peer" && !view.create) };
}
