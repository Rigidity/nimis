// Going back on a phone, where the sidebar and the open view take turns filling the screen.

export interface PhoneBack {
  /** What the back button says. */
  label: "Threads" | "Settings" | "Dashboard" | "Build slots";
  /** Where it goes: the sidebar, Settings' list of sections, or the page the thread was opened from. */
  to: "sidebar" | "settings" | "dashboard" | "build-slots";
  /**
   * Whether a swipe right goes back too. Only from a thread, the dashboard, build slots, or a section of Settings to the list of
   * them (which keeps the draft); the other forms would throw away unsaved edits.
   */
  swipe: boolean;
}

/** How the open view goes back on a phone. */
export function phoneBack(view: { kind: string; section?: string; from?: string; create?: boolean }): PhoneBack {
  if (view.kind === "settings" && view.section !== undefined) return { label: "Settings", to: "settings", swipe: true };
  if ((view.kind === "thread" || view.kind === "peer") && view.from === "dashboard") return { label: "Dashboard", to: "dashboard", swipe: true };
  if ((view.kind === "thread" || view.kind === "peer") && view.from === "build-slots") return { label: "Build slots", to: "build-slots", swipe: true };
  return { label: "Threads", to: "sidebar", swipe: view.kind === "build-slots" || view.kind === "thread" || view.kind === "dashboard" || (view.kind === "peer" && !view.create) };
}
