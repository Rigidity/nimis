import { expect, it, vi } from "vitest";
import { PROVIDERS, type ProviderId } from "@shared/providers";
import { incognitoSession } from "./incognitoSession";

const empty = { listProjects: () => [], getAssistantThread: () => undefined, assistantInstructions: () => null };

function setup() {
  const settings = { defaultModel: PROVIDERS.claude.defaultModel, providers: ["claude"] as ProviderId[] };
  const close = vi.fn(async () => {});
  const send = vi.fn(async () => "reply");
  const open = vi.fn(async () => ({ privacy: "incognito" as const, send, close, openBrowser: async () => {} }));
  const session = incognitoSession(Promise.resolve(open), () => settings, empty);
  return { session, settings, open, send, close };
}

it("never sends before startup or reattaches after shutdown during allocation", async () => {
  const { session, open, close, send } = setup();
  let allocating!: () => void;
  const opening = new Promise<void>(resolve => { allocating = resolve; });
  const allocate = open.getMockImplementation()!;
  open.mockImplementationOnce(async () => {
    allocating();
    return allocate();
  });
  const started = session.start(1);
  expect(await session.send(1, "early", [])).toBeNull();
  await opening;
  await session.shutdown();
  expect(await started).toBeNull();
  expect(await session.start(2)).toBeNull();
  expect(close).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});

it("refuses unknown models and changing provider settings without fallback", async () => {
  const { session, settings, open, close, send } = setup();
  settings.defaultModel = "custom";
  expect(await session.start(1)).toBeNull();
  expect(open).not.toHaveBeenCalled();
  settings.defaultModel = PROVIDERS.claude.defaultModel;
  await session.start(2);
  settings.providers = ["codex"];
  expect(await session.send(2, "hello", [])).toBeNull();
  expect(send).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it("discards late replies and blocks overlap while allowing a fresh session", async () => {
  const { session, send } = setup();
  await session.start(1);
  let reply!: (text: string) => void;
  send.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  const pending = session.send(1, "hello", []);
  expect(await session.send(1, "duplicate", [])).toBeNull();
  expect(send).toHaveBeenCalledOnce();
  await session.close(1);
  expect(await session.start(2)).toBeTruthy();
  reply("late reply");
  expect(await pending).toBeNull();
  expect(await session.send(2, "new", [])).toBe("reply");
});

it("redacts provider failures and retries failed cleanup on shutdown", async () => {
  const { session, send, close } = setup();
  await session.start(1);
  send.mockRejectedValueOnce(new Error("secret"));
  close.mockRejectedValueOnce(new Error("secret"));
  await expect(session.send(1, "hello", [])).rejects.toThrow(/^Incognito cleanup failed\.$/);
  expect(await session.start(2)).toBeNull();
  expect(await session.send(1, "retry", [])).toBeNull();
  await session.shutdown();
  expect(close).toHaveBeenCalledTimes(2);
});

it("waits for startup cleanup when quitting before any window opens", async () => {
  const { open, settings } = setup();
  let finish!: () => void;
  const sweep = new Promise<void>(resolve => { finish = resolve; });
  const session = incognitoSession(sweep.then(() => open), () => settings, empty);
  let stopped = false;
  const shutdown = session.shutdown().then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve));
  expect(stopped).toBe(false);
  expect(await session.start(1)).toBeNull();
  finish();
  await shutdown;
  expect(stopped).toBe(true);
  expect(open).not.toHaveBeenCalled();
});
