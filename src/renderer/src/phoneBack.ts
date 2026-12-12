// Going back on a phone, where the sidebar and the open view take turns filling the screen.

export interface PhoneBack {
  /** What the back button says. */
  label: "Threads" | "Settings";
  /** Where it goes: the sidebar, or Settings' list of sections. */
  to: "sidebar" | "settings";
  /**
   * Whether a swipe right goes back too. Only from a thread, or a section of Settings to the list of
   * them (which keeps the draft); the other forms would throw away unsaved edits.
   */
  swipe: boolean;
}

/** How the open view goes back on a phone. */
export function phoneBack(view: { kind: string; section?: string }): PhoneBack {
  if (view.kind === "settings" && view.section !== undefined) return { label: "Settings", to: "settings", swipe: true };
  return { label: "Threads", to: "sidebar", swipe: view.kind === "thread" };
}
