import { Notification, type NotificationAction, type NotificationConstructorOptions } from "electron";
import type { NotificationSpec } from "./notifications";

/** What the backend hears about a notification it asked for (see BackendService). */
type NotificationEvent = "notificationClicked" | "notificationAction" | "notificationDismissed";

/** Electron leaves out an action that isn't a button, but it still takes an index. */
const SKIPPED: NotificationAction = { type: "selection" };

/** The system notifications on screen, by the id the backend gave them, kept so their handlers stay alive. */
export class SystemNotifications {
  private shown = new Map<string, Notification>();
  /**
   * On Linux, the index of the next button. Electron names a button by its index, and libnotify matches
   * a click by the notification's number and that name alone. The desktop starts numbering again when it
   * restarts (Cinnamon's Ctrl+Alt+Esc), without closing what it showed. So an approval left from before
   * could share its number with a new notification, and a click on that one's first button would press
   * Allow too. No two buttons share a name here, and these start past the few another app would use.
   * Only answers are safe from this: a click beside the buttons can still open the older thread as well,
   * and closing the older notification can take the new one away.
   */
  private nextButton = 100;

  constructor(
    private readonly tell: (event: NotificationEvent, id: string, index?: number) => void,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  show(id: string, spec: NotificationSpec): void {
    const linux = this.platform === "linux";
    const buttons = spec.actions.map((text): NotificationAction => ({ type: "button", text }));
    const first = linux ? this.nextButton : 0;
    if (linux) this.nextButton += buttons.length;
    const notification = new Notification({
      title: spec.title,
      ...this.text(spec),
      groupId: spec.threadId,
      // The window plays the chime, if the alertSound setting is on.
      silent: true,
      actions: [...Array<NotificationAction>(first).fill(SKIPPED), ...buttons],
    });
    notification.on("click", () => this.tell("notificationClicked", id));
    notification.on("action", (e) => {
      const index = e.actionIndex - first;
      // One that's closed, or a button it doesn't have, answers nothing.
      if (linux && (this.shown.get(id) !== notification || !(index in buttons))) return;
      this.tell("notificationAction", id, index);
    });
    notification.on("close", () => {
      // Linux doesn't say who closed it, and Cinnamon closes them all when Nimis gets the focus. Only a
      // user's own dismissal should clear the alert on paired devices.
      if (this.shown.delete(id) && !linux) this.tell("notificationDismissed", id);
    });
    notification.show();
    this.shown.set(id, notification);
  }

  close(id: string): void {
    this.shown.get(id)?.close();
    this.shown.delete(id);
  }

  /** Only macOS shows a subtitle; elsewhere it leads the text, which Linux desktops read as markup: a command's `<b>` or `&lt;` would be hidden. */
  private text({ subtitle, body }: NotificationSpec): Pick<NotificationConstructorOptions, "subtitle" | "body"> {
    if (this.platform === "darwin") return { subtitle, body };
    return { body: [subtitle, body].filter(Boolean).join("\n").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") };
  }
}
