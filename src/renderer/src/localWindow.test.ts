import { afterEach, expect, it, vi } from "vitest";

const { listening } = vi.hoisted(() => ({ listening: { conversation: null as string | null, dictation: false } }));
vi.mock("./conversation", () => ({ conversationThread: () => listening.conversation }));
vi.mock("./voice", () => ({ dictating: () => listening.dictation }));
vi.mock("./httpBridge", () => ({ viaHttp: () => false }));
const { incognitoOpener } = await import("./localWindow");

afterEach(() => vi.unstubAllGlobals());

it("opens Incognito only in the desktop app, and never over a page still listening to the microphone", async () => {
  const openIncognito = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("window", { openIncognito });
  vi.stubGlobal("location", { protocol: "http:" });
  expect(incognitoOpener()).toBeUndefined();
  vi.stubGlobal("location", { protocol: "file:" });
  const open = incognitoOpener()!;
  await open();
  expect(openIncognito).toHaveBeenCalledOnce();
  for (const state of [{ conversation: "thread", dictation: false }, { conversation: null, dictation: true }]) {
    Object.assign(listening, state);
    await expect(open()).rejects.toThrow("Stop dictation or end the hands-free conversation");
  }
  expect(openIncognito).toHaveBeenCalledOnce();
  vi.stubGlobal("window", {});
  expect(incognitoOpener()).toBeUndefined();
});
