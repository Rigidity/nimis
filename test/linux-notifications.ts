// Linux only, by hand: shows notifications with the real Electron and libnotify against a mock
// notification server that numbers from 1 again when it restarts, as Cinnamon does. Needs
// python3-dbusmock. Run in a session bus of its own, under a display, so it never reaches the desktop's:
//   dbus-run-session -- xvfb-run -a node_modules/.bin/tsx test/linux-notifications.ts
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { build } from "esbuild"; // Comes with tsx.
import type { NotificationSpec } from "../src/main/notifications";
import { electronBinary } from "../src/main/relaunch";

const dir = mkdtempSync(join(tmpdir(), "nimis-linux-notifications-"));
const NAME = "org.freedesktop.Notifications";
const OBJECT = "/org/freedesktop/Notifications";
const approval: NotificationSpec = { threadId: "t1", title: "Approval", subtitle: "Claude wants to use Bash", body: "a && echo '<b>x</b>'", actions: ["Allow", "Deny"] };
const finished: NotificationSpec = { threadId: "t2", title: "Finished", subtitle: "", body: "Done.", actions: ["Open"] };

async function until<T>(what: string, check: () => T | undefined | false, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const busctl = (...args: string[]) => execFileSync("busctl", ["--user", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const owned = () => {
  try {
    return busctl("call", "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "NameHasOwner", "s", NAME).includes("true");
  } catch {
    return false;
  }
};

/** Starts the mock server; `calls` lists what it was asked, such as "Notify". */
let servers = 0;
async function serve(capabilities: string) {
  const log = join(dir, `server-${++servers}.log`);
  const child = spawn("python3", ["-m", "dbusmock", "--session", "--logfile", log, "--template", "notification_daemon", "--parameters", JSON.stringify({ capabilities })], { stdio: "inherit" });
  await until("the server", owned);
  // Each call starts with a timestamp; a notification's text can hold line breaks.
  const calls = (method: string) => readFileSync(log, "utf8").split(/^(?=\d+\.\d+ )/m).filter((call) => call.split(" ")[1] === method);
  return {
    calls,
    shown: () => calls("Notify"),
    async stop() {
      child.kill();
      await until("the server to stop", () => !owned());
    },
  };
}
const emit = (signal: string, types: string, ...args: string[]) =>
  busctl("call", NAME, OBJECT, "org.freedesktop.DBus.Mock", "EmitSignal", "sssav", NAME, signal, types, "2", ...args);
const press = (id: number, key: string) => emit("ActionInvoked", "us", "u", String(id), "s", key);

/** Starts Electron with only SystemNotifications in it, which prints what it tells the backend. */
async function electron() {
  const child = spawn(electronBinary(process.cwd()), [join(dir, "app.cjs")], { stdio: ["pipe", "pipe", "inherit"] });
  const told: unknown[][] = [];
  let ready = false;
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (line === "ready") ready = true;
    else if (line.startsWith("[")) told.push(JSON.parse(line));
  });
  await until("Electron", () => ready);
  return { told, send: (...command: unknown[]) => child.stdin.write(`${JSON.stringify(command)}\n`), stop: () => child.kill() };
}
/** Long enough for a signal that should do nothing to have done something. */
const settle = () => new Promise((r) => setTimeout(r, 500));

await build({
  stdin: {
    resolveDir: resolve("src/main"), loader: "ts",
    contents: `
      import { app } from "electron";
      import { createInterface } from "node:readline";
      import { SystemNotifications } from "./systemNotifications";
      app.setPath("userData", ${JSON.stringify(join(dir, "profile"))});
      app.whenReady().then(() => {
        const notifications = new SystemNotifications((...told) => console.log(JSON.stringify(told)));
        createInterface({ input: process.stdin }).on("line", (line) => {
          const [method, ...args] = JSON.parse(line);
          notifications[method](...args);
        });
        console.log("ready");
      });`,
  },
  bundle: true, platform: "node", format: "cjs", external: ["electron"], outfile: join(dir, "app.cjs"),
});

let server = await serve("actions body body-markup persistence");
let app = await electron();
app.send("show", "old", approval);
const [first] = await until("the approval", () => server.shown().length === 1 && server.shown());
console.log(first);
assert(first!.includes("a &amp;&amp; echo '&lt;b&gt;x&lt;/b&gt;'"), "the command isn't shown as it is");
const keys = (line: string) => Object.fromEntries([...line.matchAll(/"(\w+)", "(Allow|Deny|Open)"/g)].map(([, key, label]) => [label, key!]));
const { Allow, Deny } = keys(first!);
assert(Allow && Deny && Allow !== Deny, "Allow and Deny aren't both offered");

// The desktop restarts with the approval still waiting, and gives its number to another notification.
await server.stop();
server = await serve("actions body body-markup persistence");
app.send("show", "new", finished);
const [second] = await until("the second notification", () => server.shown().length === 1 && server.shown());
const { Open } = keys(second!);
assert(Open, "Open isn't offered");
press(1, Open);
press(1, "0"); // Another app's first button, if it had the number.
await until("Open", () => app.told.length > 0);
await settle();
assert.deepEqual(app.told, [["notificationAction", "new", 0]], "a click on a new notification reached the old approval");

// A closed approval takes no answer, and closing it isn't one.
app.send("show", "closed", approval);
const third = await until("the third notification", () => server.shown()[1]);
emit("NotificationClosed", "uu", "u", "2", "u", "2");
await settle();
press(2, keys(third).Allow!);
await settle();
assert.equal(app.told.length, 1, "a closed approval was answered");

// One that's open does, and a click opens its thread.
app.send("show", "open", approval);
press(3, keys(await until("the fourth notification", () => server.shown()[2])).Allow!);
await until("Allow", () => app.told.length === 2);
app.send("show", "clicked", finished);
await until("the fifth notification", () => server.shown()[3]);
press(4, "default");
await until("the click", () => app.told.length === 3);
assert.deepEqual(app.told.slice(1), [["notificationAction", "open", 0], ["notificationClicked", "clicked"]]);

// One Nimis takes away, since it was answered elsewhere, goes from the desktop and answers nothing.
app.send("show", "answered", approval);
const last = await until("the last notification", () => server.shown()[4]);
app.send("close", "answered");
await until("it to close", () => server.calls("CloseNotification").some((call) => /CloseNotification 5\s*$/.test(call)));
press(5, keys(last).Allow!);
await settle();
assert.equal(app.told.length, 3, "a notification Nimis closed was answered");
app.stop();
await server.stop();

// Without action support it still shows, with no buttons.
server = await serve("body");
app = await electron();
app.send("show", "plain", approval);
const [plain] = await until("the plain notification", () => server.shown().length === 1 && server.shown());
assert.deepEqual(keys(plain!), {}, "buttons were sent to a server without them");
app.stop();
await server.stop();
rmSync(dir, { recursive: true, force: true });
console.log("Linux notifications passed");
