import { EventEmitter } from "node:events";
import type { NotificationConstructorOptions } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SystemNotifications } from "./systemNotifications";

const { made } = vi.hoisted(() => ({ made: [] as FakeNotification[] }));
type FakeNotification = EventEmitter & { options: NotificationConstructorOptions; show(): void; close(): void };
vi.mock("electron", () => ({
  Notification: class extends EventEmitter {
    show = vi.fn();
    close = vi.fn(() => this.emit("close"));
    constructor(readonly options: NotificationConstructorOptions) {
      super();
      made.push(this);
    }
  },
}));

const approval = { threadId: "t1", title: "Fix <b>", subtitle: "Claude wants to use Bash", body: "a && echo '<b>x</b> &lt;'\nWhy", actions: ["Allow", "Deny"] };

/** Clicks the button labelled `text`, as Electron reports it. */
const press = (n: FakeNotification, text: string) => n.emit("action", { actionIndex: n.options.actions!.findIndex((a) => a.text === text) });

beforeEach(() => void made.splice(0));

function setup(platform: NodeJS.Platform) {
  const tell = vi.fn();
  return { tell, notifications: new SystemNotifications(tell, platform) };
}

describe("system notifications", () => {
  it("shows macOS's as given and passes on its buttons, clicks and dismissal", () => {
    const { tell, notifications } = setup("darwin");
    notifications.show("n1", approval);
    const [n] = made;
    expect(n!.options).toEqual({
      title: approval.title, subtitle: approval.subtitle, body: approval.body, groupId: "t1", silent: true,
      actions: [{ type: "button", text: "Allow" }, { type: "button", text: "Deny" }],
    });
    n!.emit("action", { actionIndex: 1 });
    n!.emit("click");
    n!.emit("close");
    // macOS can report the button after the close.
    n!.emit("action", { actionIndex: 0 });
    expect(tell.mock.calls).toEqual([["notificationAction", "n1", 1], ["notificationClicked", "n1"], ["notificationDismissed", "n1"], ["notificationAction", "n1", 0]]);
  });

  it("shows Linux the exact command, with the subtitle first", () => {
    const { notifications } = setup("linux");
    notifications.show("n1", approval);
    expect(made[0]!.options.subtitle).toBeUndefined();
    expect(made[0]!.options.body).toBe("Claude wants to use Bash\na &amp;&amp; echo '&lt;b&gt;x&lt;/b&gt; &amp;lt;'\nWhy");
  });

  it("passes on a Linux button and click", () => {
    const { tell, notifications } = setup("linux");
    notifications.show("n1", approval);
    press(made[0]!, "Allow");
    press(made[0]!, "Deny");
    made[0]!.emit("click");
    expect(tell.mock.calls).toEqual([["notificationAction", "n1", 0], ["notificationAction", "n1", 1], ["notificationClicked", "n1"]]);
  });

  it("gives every Linux button an index of its own, so none can press an earlier approval's", () => {
    const { tell, notifications } = setup("linux");
    notifications.show("old", approval);
    notifications.show("new", { ...approval, threadId: "t2", actions: ["Open"] });
    const [old, next] = made;
    const index = next!.options.actions!.findIndex((a) => a.text === "Open");
    // What libnotify would do if the desktop had reused the old one's number, and more loosely than it does.
    old!.emit("action", { actionIndex: index });
    // Another app's button.
    old!.emit("action", { actionIndex: 0 });
    old!.emit("action", {});
    expect(tell).not.toHaveBeenCalled();
    next!.emit("action", { actionIndex: index });
    expect(tell.mock.calls).toEqual([["notificationAction", "new", 0]]);
  });

  it("takes no answer from a closed Linux notification, and doesn't call the close a dismissal", () => {
    const { tell, notifications } = setup("linux");
    notifications.show("n1", approval);
    made[0]!.emit("close");
    press(made[0]!, "Allow");
    notifications.show("n2", approval);
    notifications.close("n2");
    expect(made[1]!.close).toHaveBeenCalledOnce();
    press(made[1]!, "Allow");
    expect(tell).not.toHaveBeenCalled();
  });
});
