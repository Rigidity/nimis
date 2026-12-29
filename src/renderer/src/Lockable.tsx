import type { ReactNode } from "react";

/**
 * Turns off the controls in it while nothing can be done to the thread, without taking room of its own. Not for text
 * fields: one that's turned off while it's typed in loses the focus, and the rest would go into the message box.
 */
export const Lockable = ({ locked, children }: { locked: boolean; children: ReactNode }) =>
  // Menus open on a press, which a disabled fieldset doesn't stop.
  <fieldset disabled={locked} className="contents disabled:pointer-events-none">{children}</fieldset>;
