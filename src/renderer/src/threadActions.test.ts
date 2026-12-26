import { afterEach, expect, it, vi } from "vitest";
import { USER_PAUSE, type QueuedMessage, type ThreadQueue } from "@shared/types";
import { toggleQueue } from "./threadActions";

const toast = vi.hoisted(() => Object.assign(vi.fn(), { info: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const queue = (ids: string[], more: Partial<ThreadQueue> = {}): ThreadQueue => ({ threadId: "t", items: ids.map((id) => ({ id }) as QueuedMessage), paused: null, ...more });

/** Switches the pause as the user sees it, with the queue as the pause leaves it, and says what was asked and shown. */
async function toggle(seen: ThreadQueue | null, after: ThreadQueue | Error = queue([], { paused: USER_PAUSE })) {
  const pauseQueue = vi.fn(async () => {
    if (after instanceof Error) throw after;
    return after;
  });
  const resumeQueue = vi.fn(async () => {});
  vi.stubGlobal("window", { nimis: { pauseQueue, resumeQueue } });
  await toggleQueue("t", seen);
  return { paused: pauseQueue.mock.calls, resumed: resumeQueue.mock.calls };
}

it("pauses a queue that sends, or one whose pause would lift, and resumes any other", async () => {
  for (const seen of [null, queue(["a"]), queue(["a"], { paused: "A turn failed.", lifts: true })]) {
    expect(await toggle(seen, queue(["a"], { paused: USER_PAUSE }))).toEqual({ paused: [["t"]], resumed: [] });
  }
  expect(await toggle(queue(["a"], { paused: USER_PAUSE }))).toEqual({ paused: [], resumed: [["t"]] });
  await toggle(queue([]), queue(["new"], { paused: USER_PAUSE }));
  expect(toast.info).not.toHaveBeenCalled();
});

it("says when the next message had already gone, or the pause failed", async () => {
  await toggle(queue(["a", "b"]), queue(["b"], { paused: USER_PAUSE }));
  expect(toast.info).toHaveBeenCalledWith(expect.stringMatching(/already gone/));
  await toggle(queue(["a"]), new Error("Offline."));
  expect(toast.info).toHaveBeenCalledTimes(1);
  expect(toast.error).toHaveBeenCalled();
});
