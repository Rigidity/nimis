import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { FakeRunner } from "../sandbox/fakeRunner";
import { makeProject, waitFor } from "../test/helpers";
import { IDLE_CLOSE_MS, IdleSessions } from "./idleSessions";
import type { AgentRunner } from "./runner";

afterEach(() => void vi.useRealTimers());

describe("closing idle sessions", () => {
  const setup = (over: Partial<AgentRunner> = {}) => {
    vi.useFakeTimers();
    const sessions = new Map<string, AgentRunner>([["t", { canClose: true, ...over } as AgentRunner]]);
    const state = { needed: false, shell: async () => false, closed: [] as string[] };
    const idle = new IdleSessions({
      sessions: () => sessions,
      needed: () => state.needed,
      runsShell: () => state.shell(),
      close: async (id) => {
        state.closed.push(id);
        sessions.delete(id);
      },
    });
    onTestFinished(() => idle.stop());
    idle.used(sessions.get("t"));
    return { idle, sessions, state };
  };

  it("closes one 30 minutes after it was last used", async () => {
    const { idle, sessions, state } = setup();
    idle.start();
    await vi.advanceTimersByTimeAsync(IDLE_CLOSE_MS - 60_000);
    idle.used(sessions.get("t"));
    await vi.advanceTimersByTimeAsync(IDLE_CLOSE_MS - 60_000);
    expect(state.closed).toEqual([]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(state.closed).toEqual(["t"]);
  });

  it.each([
    ["something needs it", (s: ReturnType<typeof setup>) => void (s.state.needed = true)],
    ["it runs a shell", (s: ReturnType<typeof setup>) => void (s.state.shell = async () => true)],
    ["its processes can't be read", (s: ReturnType<typeof setup>) => void (s.state.shell = async () => { throw new Error("no ps"); })],
    ["the provider says something is left", (s: ReturnType<typeof setup>) => void s.sessions.set("t", Object.assign(s.sessions.get("t")!, { canClose: false }))],
    ["the provider can't tell", (s: ReturnType<typeof setup>) => void s.sessions.set("t", Object.assign(s.sessions.get("t")!, { canClose: undefined }))],
    ["it's used during the last look", (s: ReturnType<typeof setup>) => void (s.state.shell = async () => (s.idle.used(s.sessions.get("t")), false))],
    ["it's replaced during the last look", (s: ReturnType<typeof setup>) => void (s.state.shell = async () => (s.sessions.set("t", { canClose: true } as AgentRunner), false))],
  ])("leaves one open while %s", async (_, change) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = setup();
    await vi.advanceTimersByTimeAsync(IDLE_CLOSE_MS);
    change(s);
    await s.idle.check();
    expect(s.state.closed).toEqual([]);
  });
});

describe("a thread whose idle session is closed", () => {
  async function thread(prompt = "remember the teapot", timeScale = 0.02) {
    const started: { session: string | null; model: string | null; effort: string; mode: string }[] = [];
    let stops = 0;
    const t = await makeProject({
      runner: (thread, hooks) => {
        started.push({ session: thread.sessionId, model: thread.model, effort: thread.effort, mode: thread.permissionMode });
        const runner = new FakeRunner(thread, hooks, { timeScale });
        const stop = runner.stop.bind(runner);
        return Object.assign(runner, {
          stop: () => (stops++, stop()),
          composerCommands: async () => [{ name: "inspect", description: "", argumentHint: "" }],
        });
      },
      backend: { idleCloseMs: 0 },
    });
    onTestFinished(() => t.backend.shutdown());
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode: "bypassPermissions" });
    const idle = () => waitFor(() => t.statusOf(id) === "idle" && !t.backend["inTurn"](id), "the turn to end");
    return { t, id, started, idle, stops: () => stops, check: () => t.backend["idleSessions"].check() };
  }

  it("carries on the same conversation with the same settings, and looks no different meanwhile", async () => {
    const { t, id, started, idle, stops, check } = await thread();
    await idle();
    await waitFor(() => t.thread(id)!.titleSource === "auto", "its title");
    await t.backend.setEffort(id, "low");
    const before = { thread: t.thread(id), events: t.backend.getEvents(id), commands: await t.backend.composerCommands(id) };
    await check();
    expect(stops()).toBe(1);
    expect(t.backend["runners"].has(id)).toBe(false);
    expect({ thread: t.thread(id), events: t.backend.getEvents(id), commands: await t.backend.composerCommands(id) }).toEqual(before);
    expect(before.commands).toHaveLength(1);

    t.backend.sendMessage(id, "what was it?");
    await waitFor(() => t.results(id).length === 2, "the next turn");
    await idle();
    expect(started).toHaveLength(2);
    expect(started[1]).toEqual({ session: before.thread!.sessionId, model: before.thread!.model, effort: "low", mode: "bypassPermissions" });
    expect(started[1].session).toBeTruthy();
    expect(t.eventKinds(id)).not.toContain("error");
  });

  it("takes a message sent while the old session is still ending", async () => {
    const { t, id, started, idle, check } = await thread();
    await idle();
    const closing = check();
    await waitFor(() => !t.backend["runners"].has(id), "the session to be let go");
    t.backend.sendMessage(id, "what was it?");
    await closing;
    await waitFor(() => t.results(id).length === 2, "the next turn");
    await idle();
    expect(started).toHaveLength(2);
    expect(t.eventKinds(id)).not.toContain("error");
  });

  it("isn't closed while it works, waits for something or has background work", async () => {
    const { t, id, idle, stops, check } = await thread("background", 0.1);
    await check(); // During the turn.
    await waitFor(() => !t.backend["inTurn"](id) && t.backend["hasActiveTasks"](id), "the background command");
    await check();
    expect(stops()).toBe(0);
    await waitFor(() => !t.backend["hasActiveTasks"](id) && t.results(id).length === 2, "its report");
    await idle();

    const { backend } = t;
    const needed = () => backend["sessionNeeded"](id);
    expect(needed()).toBe(false);
    const during = (change: () => () => void) => {
      const undo = change();
      const result = needed();
      undo();
      return result;
    };
    const stub = (target: object, name: string, value: unknown) => () => {
      const spy = vi.spyOn(target as Record<string, () => unknown>, name).mockReturnValue(value);
      return () => spy.mockRestore();
    };
    expect(during(stub(backend["approvals"], "waiting", true))).toBe(true);
    expect(during(stub(backend["store"], "listQueue", [{}]))).toBe(true);
    expect(during(stub(backend["devServers"], "get", [3000]))).toBe(true);
    expect(during(stub(backend["sideChats"], "get", [{ status: "running" }]))).toBe(true);
    expect(during(stub(backend["store"], "continuity", { pending: true }))).toBe(true);
    expect(during(stub(backend, "sessionGone", true))).toBe(true);
    for (const patch of [{ assistant: true }, { sessionId: null }, { status: "error" as const }]) {
      expect(during(stub(backend["store"], "getThread", { ...t.thread(id)!, ...patch }))).toBe(true);
    }
    // One that only watches, such as a monitor, doesn't count as activity.
    backend["setTasks"](id, new Map([["m", { ambient: true }]]) as never);
    expect(needed()).toBe(true);
    backend["setTasks"](id, null);
    expect(needed()).toBe(false);
    await check();
    expect(stops()).toBe(1);
  });
});
