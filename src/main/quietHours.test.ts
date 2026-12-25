import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChosenMode } from "@shared/attention";
import { tempDir } from "../test/helpers";
import { Store } from "./db";
import { checkHours, lastQuietEnd, PhoneDigest, quietNow } from "./quietHours";

const overnight = { enabled: true, start: "22:00", end: "08:00" };
const at = (hour: number, minute = 0) => new Date(2026, 0, 1, hour, minute).getTime();

afterEach(() => {
  vi.useRealTimers();
});

it("uses local half-open intervals, including across midnight", () => {
  const day = { enabled: true, start: "08:00", end: "22:00" };
  for (const [time, quiet] of [[at(21, 59), false], [at(22), true], [at(0), true], [at(7, 59), true], [at(8), false]] as const) {
    expect(quietNow(overnight, time)).toBe(quiet);
    expect(quietNow(day, time)).toBe(!quiet);
    expect(quietNow({ ...overnight, enabled: false }, time)).toBe(false);
  }
  for (const start of ["", "8:00", "24:00", "23:60", "08:00"]) expect(() => checkHours({ ...overnight, start })).toThrow();
});

function withSource(db = ":memory:") {
  const store = new Store(db);
  if (!store.getThread("worker")) {
    store.insertProject({ id: "repo", name: "Repo", path: "/repo", setupScript: "", createdAt: 0 });
    store.insertThread({
      id: "worker", projectId: "repo", title: "Worker", titleSource: "user", titledAtTurn: 0, status: "idle",
      workspace: "local", cwd: "/repo", worktreePath: null, branch: null, sessionId: null, provider: "claude",
      model: "sonnet", permissionMode: "plan", effort: "medium", costUsd: 0, error: null, createdAt: 1, updatedAt: 1,
    });
  }
  return store;
}

function setup() {
  const db = join(tempDir(), "test.db");
  const settings = { phoneQuietHours: { ...overnight }, ntfyTopic: "https://example.invalid/test", ntfyToken: "" };
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  vi.useFakeTimers({ now: at(7, 59) });
  const start = () => new PhoneDigest(withSource(db), () => settings, () => Date.now(), fetch);
  return { settings, start, fetch };
}

it("doesn't let what quiet hours held replace a sleeping thread's own message", () => {
  const { start, fetch } = setup();
  const queue = start();
  const { store } = queue as unknown as { store: Store };
  store.updateThread("worker", { snoozedUntil: at(23) });
  queue.defer({ message: "Your own", priority: "high" }, "worker", false);
  queue.defer({ message: "From an update", priority: "high" }, "worker", false, undefined, false, "message");
  queue.refresh();
  store.updateThread("worker", { snoozedUntil: null });
  vi.setSystemTime(at(9));
  queue.refresh();
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).message)).toEqual(["Your own\nFrom an update"]);
  queue.close();
});

it("keeps the latest turn's message through an update's turn, not one from before it", () => {
  const { start, fetch } = setup();
  const queue = start();
  const { store } = queue as unknown as { store: Store };
  const input = (uuid: string) => store.appendEvent("worker", { kind: "user", text: "hello", uuid });
  input("one");
  queue.defer({ message: "Superseded" }, "worker", true, undefined, true);
  input("two");
  queue.defer({ message: "Latest" }, "worker", true, undefined, true);
  queue.keep("worker");
  input("update");
  vi.setSystemTime(at(9));
  queue.refresh();
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).message)).toEqual(["Latest"]);
  queue.close();
});

it("keeps an urgent message for when its thread wakes, through an update's turn", () => {
  const { start, fetch } = setup();
  const queue = start();
  const { store } = queue as unknown as { store: Store };
  store.appendEvent("worker", { kind: "user", text: "hello", uuid: "one" });
  store.updateThread("worker", { snoozedUntil: at(23) });
  queue.defer({ message: "Blocked", priority: "high" }, "worker", false);
  queue.keep("worker");
  store.appendEvent("worker", { kind: "user", text: "hello", uuid: "update" });
  queue.refresh();
  expect(fetch).not.toHaveBeenCalled();
  store.updateThread("worker", { snoozedUntil: null });
  queue.refresh();
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).message)).toEqual(["Blocked"]);
  queue.close();
});

it("limits how many held or requested messages a sleeping thread keeps", () => {
  for (const [updates, asked] of [["message", false], [undefined, true]] as const) {
    const { start } = setup();
    const queue = start();
    const { store } = queue as unknown as { store: Store };
    store.updateThread("worker", { snoozedUntil: at(23) });
    for (let i = 0; i < 100; i++) queue.defer({ message: `Update ${i}` }, "worker", true, undefined, false, updates, asked);
    expect(() => queue.defer({ message: "One more" }, "worker", true, undefined, false, updates, asked)).toThrow(/recap full/);
    queue.close();
  }
});

it("persists the recap and retry delay across restarts, then clears acknowledged updates", async () => {
  const { start, fetch } = setup();
  fetch.mockResolvedValueOnce(new Response("", { status: 503 }));
  const first = start();
  first.defer({ message: "One" }, "worker");
  first.close();
  const second = start();
  second.defer({ message: "One" }, "worker");
  second.defer({ title: "Test", message: "Two" }, "worker");
  await vi.advanceTimersByTimeAsync(59_999);
  expect(fetch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledTimes(1);
  second.close();
  const third = start();
  await vi.advanceTimersByTimeAsync(59_999);
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toMatchObject({ message: "One\nTest — Two" });
  third.close();
  start().close();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("discards old recipients, bounds Unicode recaps and never overlaps sends", async () => {
  const { settings, start, fetch } = setup();
  let finish!: (response: Response) => void;
  fetch.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const queue = start();
  queue.defer({ message: "private" }, "worker");
  settings.ntfyTopic = "https://example.invalid/other";
  queue.refresh();
  for (let i = 0; i < 10; i++) queue.defer({ message: i + "🙂".repeat(490) }, "worker");
  settings.phoneQuietHours.enabled = false;
  queue.refresh();
  queue.refresh();
  expect(fetch).toHaveBeenCalledTimes(1);
  const body = JSON.parse(String(fetch.mock.calls[0][1]?.body));
  expect(body.topic).toBe("other");
  expect(body.message).not.toContain("private");
  expect(body.message).toContain("9 more");
  expect(Buffer.byteLength(body.message)).toBeLessThan(4096);
  settings.phoneQuietHours.enabled = true;
  queue.defer({ message: "Later" }, "worker");
  finish(new Response());
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(fetch.mock.calls[1][1]?.body)).message).toBe("Later");
  queue.close();
});

it("catches up on startup after missing the end and records an acknowledgement during shutdown", async () => {
  const { start, fetch } = setup();
  const queue = start();
  queue.defer({ message: "Ready" }, "worker");
  queue.close();
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(fetch).not.toHaveBeenCalled();
  start().close();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(fetch).toHaveBeenCalledTimes(1);
  start().close();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("does not publish a rejected enqueue later or forward a recap through redirects", async () => {
  const store = withSource();
  const settings = { phoneQuietHours: { ...overnight }, ntfyTopic: "https://example.invalid/test", ntfyToken: "privateToken" };
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  const queue = new PhoneDigest(store, () => settings, () => at(23), fetch);
  vi.spyOn(store, "setSetting").mockImplementationOnce(() => { throw new Error("disk full"); });
  expect(() => queue.defer({ message: "Rejected" }, "worker")).toThrow("disk full");
  queue.defer({ message: "Accepted" }, "worker");
  settings.phoneQuietHours.enabled = false;
  queue.refresh();
  const request = fetch.mock.calls[0][1]!;
  expect(JSON.parse(String(request.body)).message).toBe("Accepted");
  expect(request.redirect).toBe("error");
  queue.close();
});

it("respects new quiet hours during backoff and drops failed deliveries when the topic is cleared", async () => {
  const { start, fetch, settings } = setup();
  fetch.mockRejectedValueOnce(new Error("offline"));
  const queue = start();
  queue.defer({ message: "Private" }, "worker");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetch).toHaveBeenCalledTimes(1);
  settings.phoneQuietHours.end = "09:00";
  queue.refresh();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(fetch).toHaveBeenCalledTimes(1);
  settings.ntfyTopic = "";
  queue.refresh();
  queue.close();
  settings.ntfyTopic = "https://example.invalid/test";
  settings.phoneQuietHours.enabled = false;
  start().close();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("retries a failed local acknowledgement without sending a second recap", async () => {
  const store = withSource();
  const settings = { phoneQuietHours: { ...overnight }, ntfyTopic: "https://example.invalid/test", ntfyToken: "" };
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
  vi.useFakeTimers({ now: at(7, 59) });
  const queue = new PhoneDigest(store, () => settings, () => Date.now(), fetch);
  queue.defer({ message: "Ready" }, "worker");
  const write = store.setSetting.bind(store);
  vi.spyOn(store, "setSetting").mockImplementationOnce(write)
    .mockImplementationOnce(() => { throw new Error("disk full"); })
    .mockImplementationOnce(() => { throw new Error("disk full"); });
  await vi.advanceTimersByTimeAsync(180_000);
  queue.close();
  new PhoneDigest(store, () => settings, () => Date.now(), fetch).close();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("retains a due recap and schedules a single retry when the timer cannot read settings", async () => {
  const { settings, fetch } = setup();
  const read = vi.fn(() => settings);
  const queue = new PhoneDigest(withSource(), read, Date.now, fetch);
  queue.defer({ message: "Waiting" }, "worker");
  await vi.advanceTimersByTimeAsync(30_000);
  read.mockImplementationOnce(() => { throw new Error("SQLITE_BUSY"); });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).message).toBe("Waiting");
  await vi.advanceTimersByTimeAsync(120_000);
  expect(fetch).toHaveBeenCalledTimes(1);
  queue.close();
});

it("persists the one-hour retry ceiling after a backward clock jump without extending it on restart", async () => {
  const { start, fetch } = setup();
  fetch.mockRejectedValueOnce(new Error("offline"));
  const first = start();
  first.defer({ message: "Ready" }, "worker");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetch).toHaveBeenCalledTimes(1);
  first.close();
  vi.setSystemTime(Date.now() - 10 * 86_400_000);
  const second = start();
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  second.close();
  const third = start();
  await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(fetch).toHaveBeenCalledTimes(2);
  third.close();
});

it("keeps the new recipient's updates separate if the topic change refresh failed", async () => {
  const { settings, fetch } = setup();
  const read = vi.fn(() => settings);
  const queue = new PhoneDigest(withSource(), read, Date.now, fetch);
  queue.defer({ message: "Old topic only" }, "worker");
  settings.ntfyTopic = "https://example.invalid/new";
  read.mockImplementationOnce(() => { throw new Error("SQLITE_BUSY"); });
  queue.refresh();
  queue.defer({ message: "New topic only" }, "worker");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({ topic: "new", message: "New topic only" });
  queue.close();
});

it("honors a saved topic removal even if reads fail until the topic is restored", async () => {
  const { settings, fetch } = setup();
  const read = vi.fn(() => settings);
  const queue = new PhoneDigest(withSource(), read, Date.now, fetch);
  queue.defer({ message: "Discard me" }, "worker");
  read.mockImplementation(() => { throw new Error("SQLITE_BUSY"); });
  queue.refresh("");
  read.mockImplementation(() => settings);
  queue.refresh(settings.ntfyTopic);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(fetch).not.toHaveBeenCalled();
  queue.close();
});

it.each([true, false])("reauthorizes legacy quiet hours entries through Focus and drops untraceable content (seen %s)", seen => {
  const { settings, fetch } = setup();
  const store = withSource();
  const key = "deferredPhoneUpdates";
  const batch = { topic: settings.ntfyTopic, attempts: 0, retryAt: 0, extra: 2 };
  const phone = { ...settings, phoneQuietHours: { ...overnight, enabled: false }, attentionMode: "focus" as "focus" | "normal" };
  const start = () => new PhoneDigest(store, () => phone, Date.now, fetch);
  store.setSetting(key, { ...batch, lines: ["unknown"] });
  start().close();
  expect(store.getValue(key)).toBeNull();
  store.updateThread("worker", { attentionAt: 123 });
  store.setSetting(key, { ...batch, entries: [
    { line: "unknown", origin: null },
    { line: "known", origin: { thread: "worker", turn: 0, urgent: false, deferred: false, priority: "default" } },
  ] });
  start().close();
  expect(fetch).not.toHaveBeenCalled();
  if (seen) store.updateThread("worker", { attentionAt: null });
  phone.attentionMode = "normal";
  start().close();
  expect(fetch).toHaveBeenCalledTimes(seen ? 0 : 1);
  if (!seen) expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).message).toBe("known");
});

describe("the dashboard's line", () => {
  const on = (day: number, hour: number, minute = 0) => new Date(2026, 0, day, hour, minute).getTime();
  const sent = (fetch: ReturnType<typeof setup>["fetch"]) => fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)) as { topic: string; title: string; message: string });

  function withLine(line: string | null = "2 questions waiting") {
    const db = join(tempDir(), "test.db");
    const settings = { phoneQuietHours: { ...overnight }, ntfyTopic: "https://example.invalid/test", ntfyToken: "", attentionMode: "normal" as ChosenMode, sleepingSince: null as number | null, alertPreview: true };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response());
    const state = { line };
    vi.useFakeTimers({ now: on(1, 21) });
    const start = () => new PhoneDigest(withSource(db), () => settings, () => Date.now(), fetch, undefined, undefined, () => state.line);
    return { settings, fetch, state, start };
  }

  it("finds when quiet hours last ended", () => {
    expect(lastQuietEnd(overnight, on(2, 8))).toBe(on(2, 8));
    expect(lastQuietEnd(overnight, on(2, 7, 59))).toBe(on(1, 8));
    expect(lastQuietEnd(overnight, on(2, 23))).toBe(on(2, 8));
  });

  it("sends a recap by itself, once each morning, even across restarts", async () => {
    const { start, fetch } = withLine();
    let queue = start();
    await vi.advanceTimersByTimeAsync(10 * 60 * 60_000);
    expect(fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(61 * 60_000);
    expect(sent(fetch)).toMatchObject([{ title: "Nimis · Quiet hours recap", message: "2 questions waiting" }]);
    // ntfy's default. A low one would come without a sound.
    expect(sent(fetch)[0]).toMatchObject({ priority: 3 });
    queue.close();
    queue = start();
    await vi.advanceTimersByTimeAsync(12 * 60 * 60_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(12 * 60 * 60_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    queue.close();
  });

  it("isn't sent again after a restart in the middle of sending", async () => {
    const { start, fetch } = withLine();
    let queue = start();
    fetch.mockReturnValue(new Promise(() => {}));
    vi.setSystemTime(on(2, 8));
    await vi.advanceTimersByTimeAsync(60_000);
    queue.close();
    queue = start();
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    queue.close();
  });

  it("isn't sent until it can be saved that it was", async () => {
    const { start, fetch } = withLine();
    const queue = start();
    vi.setSystemTime(on(2, 8));
    const save = vi.spyOn(queue["store"], "setSetting").mockImplementation((key) => { if (key === "dashboardRecap") throw new Error("disk full"); });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).not.toHaveBeenCalled();
    save.mockRestore();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    queue.close();
  });

  it("comes up to four hours late, and once more after the clock was put back", async () => {
    const { start, fetch } = withLine();
    const queue = start();
    vi.setSystemTime(on(5, 11, 50));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.setSystemTime(on(3, 9));
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    queue.close();
  });

  it("leads the recap of held updates, also when one that failed is sent again", async () => {
    const { start, fetch } = withLine();
    const queue = start();
    vi.setSystemTime(on(1, 23));
    queue.defer({ message: "Parser finished" }, "worker", true, undefined, true);
    fetch.mockRejectedValueOnce(new Error("offline"));
    vi.setSystemTime(on(2, 8));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(sent(fetch).map(n => n.message)).toEqual(Array(2).fill("2 questions waiting\nParser finished"));
    queue.close();
  });

  it("still comes after the topic changes while updates are held", async () => {
    const { start, fetch, settings } = withLine();
    const queue = start();
    vi.setSystemTime(on(1, 23));
    queue.defer({ message: "Parser finished" }, "worker", true, undefined, true);
    settings.ntfyTopic = "https://example.invalid/another";
    queue.refresh(settings.ntfyTopic);
    vi.setSystemTime(on(2, 8));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent(fetch)).toMatchObject([{ topic: "another", message: "2 questions waiting" }]);
    queue.close();
  });

  it("waits for the user to get up when they sleep past quiet hours", async () => {
    const { start, fetch, settings } = withLine();
    settings.sleepingSince = on(1, 21);
    const queue = start();
    vi.setSystemTime(on(2, 9));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).not.toHaveBeenCalled();
    settings.sleepingSince = null;
    queue.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent(fetch)).toMatchObject([{ message: "2 questions waiting" }]);
    queue.close();
  });

  it("says nothing when nothing waits, and doesn't send one for a question asked later", async () => {
    const { start, fetch, state } = withLine(null);
    const queue = start();
    vi.setSystemTime(on(2, 8));
    await vi.advanceTimersByTimeAsync(60_000);
    state.line = "1 question waiting";
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(fetch).not.toHaveBeenCalled();
    queue.close();
  });

  it("starts with the next night after quiet hours or the topic are set, and never late in the day", async () => {
    const { start, fetch, settings } = withLine();
    settings.phoneQuietHours.enabled = false;
    vi.setSystemTime(on(2, 9));
    const queue = start();
    settings.phoneQuietHours.enabled = true;
    queue.refresh();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    // Moving the end to a time just past isn't a morning.
    settings.phoneQuietHours.end = "09:30";
    queue.refresh();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    // Nor is turning the same hours off for the night and on again once they'd have ended.
    settings.phoneQuietHours.enabled = false;
    queue.refresh();
    vi.setSystemTime(on(3, 10));
    settings.phoneQuietHours.enabled = true;
    queue.refresh();
    await vi.advanceTimersByTimeAsync(60_000);
    // Asleep until the afternoon.
    vi.setSystemTime(on(4, 14));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(fetch).not.toHaveBeenCalled();
    queue.close();
  });

  it("says nothing after Focus about what came up during it", async () => {
    const { start, fetch, settings, state } = withLine(null);
    const queue = start();
    settings.attentionMode = "focus";
    vi.setSystemTime(on(2, 8));
    await vi.advanceTimersByTimeAsync(60_000);
    state.line = "1 question waiting";
    settings.attentionMode = "normal";
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(fetch).not.toHaveBeenCalled();
    queue.close();
  });

  it("waits for Focus to end, hides its text when previews are off, and retries a failure", async () => {
    const { start, fetch, settings } = withLine();
    const queue = start();
    settings.attentionMode = "focus";
    vi.setSystemTime(on(2, 8));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).not.toHaveBeenCalled();
    settings.attentionMode = "normal";
    settings.alertPreview = false;
    fetch.mockRejectedValueOnce(new Error("offline"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(sent(fetch).map(n => n.message)).toEqual(["Open Nimis for an update.", "Open Nimis for an update."]);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    queue.close();
  });
});
