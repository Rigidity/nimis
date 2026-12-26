import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { FakeRunner } from "../sandbox/fakeRunner";
import { makeProject, tempDir, waitFor } from "../test/helpers";
import { FakeCodexServer } from "./codex/fakeServer";
import { CodexRunner } from "./codex/runner";
import { hasSavedJobs, IDLE_CLOSE_MS, IdleSessions } from "./idleSessions";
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
      mayRunShell: () => state.shell(),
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

it("finds the jobs Claude Code saved for a folder, and counts ones it can't read", () => {
  const folder = tempDir();
  expect(hasSavedJobs(folder)).toBe(false);
  mkdirSync(join(folder, ".claude"));
  for (const [text, found] of [[`{"tasks":[{"id":"a","cron":"0 9 * * *","prompt":"check"}]}`, true], ["{", true], ["{}", true], ["null", true], [`{"tasks":[]}`, false]] as const) {
    writeFileSync(join(folder, ".claude", "scheduled_tasks.json"), text);
    expect(hasSavedJobs(folder)).toBe(found);
  }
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
    // The fake agent has no process of its own.
    const shell = vi.spyOn(t.backend["processes"], "mayRunShell").mockResolvedValue(false);
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode: "bypassPermissions" });
    const idle = () => waitFor(() => t.statusOf(id) === "idle" && !t.backend["inTurn"](id), "the turn to end");
    return { t, id, shell, started, idle, stops: () => stops, check: () => t.backend["idleSessions"].check() };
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
    const { t, id, shell, idle, stops, check } = await thread("background", 0.1);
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
    const jobs = join(t.thread(id)!.cwd, ".claude");
    mkdirSync(jobs, { recursive: true });
    writeFileSync(join(jobs, "scheduled_tasks.json"), `{"tasks":[{"id":"a"}]}`);
    expect(needed()).toBe(true);
    writeFileSync(join(jobs, "scheduled_tasks.json"), `{"tasks":[]}`);
    let applied!: () => void;
    vi.spyOn(backend["runners"].get(id)!, "setEffort").mockReturnValue(new Promise((resolve) => (applied = resolve)));
    const change = backend.setEffort(id, "low");
    expect(needed()).toBe(true);
    applied();
    await change;
    shell.mockResolvedValue(true);
    await check();
    // Its process wasn't recorded.
    shell.mockRestore();
    await check();
    expect(stops()).toBe(0);
    vi.spyOn(backend["processes"], "mayRunShell").mockResolvedValue(false);
    await check();
    expect(stops()).toBe(1);
  });

  it("still ends the old session when that can't be saved", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { t, id, started, idle, stops, check } = await thread();
    await idle();
    vi.spyOn(t.backend as unknown as { recordBackgroundTasks(): void }, "recordBackgroundTasks").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await check();
    expect(stops()).toBe(1);
    t.backend.sendMessage(id, "what was it?");
    await waitFor(() => t.results(id).length === 2, "the next turn");
    expect(started).toHaveLength(2);
  });

  it("doesn't offer its old commands once the thread switched provider", async () => {
    const { t, id, idle, check } = await thread();
    await idle();
    await check();
    expect(await t.backend.composerCommands(id)).toHaveLength(1);
    await t.backend["duringSwitch"](id, () => {});
    expect(await t.backend.composerCommands(id)).toEqual([]);
  });

  function completeTurn(server: FakeCodexServer) {
    server.notify("turn/started", { threadId: "codex-thread", turn: { id: "turn" } });
    server.notify("item/started", { threadId: "codex-thread", turnId: "turn", item: { type: "userMessage", id: "u", clientId: server.last("turn/start")!.clientUserMessageId } });
    server.notify("turn/completed", { threadId: "codex-thread", turn: { id: "turn", status: "completed" } });
  }

  it.each(["idle", "shell", "timeout", "interactive", "during refresh", "save failed"])("leaving Plan only closes a safe idle Codex server and preserves skills (%s)", async state => {
    const server = new FakeCodexServer({ "turn/start": () => ({ turn: { id: "turn", status: "inProgress" } }) });
    const t = await makeProject({
      runner: (thread, hooks) => new CodexRunner(thread, hooks, () => server),
      backend: { findAgent: () => "/opt/codex" },
    });
    vi.spyOn(t.backend["processes"], "mayRunShell").mockResolvedValue(state === "shell");
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", provider: "codex", permissionMode: "plan" });
    await waitFor(() => server.count("turn/start") === 1, "Plan turn");
    completeTurn(server);
    await waitFor(() => t.results(id).length === 1 && t.statusOf(id) === "idle", "its end");
    const skills = { data: [{ skills: [{ enabled: true, name: "docs", description: "Find docs" }] }] };
    if (state === "save failed") {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(t.backend as unknown as { recordBackgroundTasks(): void }, "recordBackgroundTasks").mockImplementationOnce(() => {
        throw new Error("disk full");
      });
    }
    vi.useFakeTimers();
    const slow = () => new Promise(resolve => setTimeout(() => resolve(skills), 6_000));
    server.handle("skills/list", state === "timeout" || state === "interactive" ? slow : () => skills);
    let interactive = state === "interactive" ? t.backend.composerCommands(id) : null;
    if (state === "during refresh") {
      vi.mocked(t.backend["processes"].mayRunShell).mockImplementationOnce(async () => {
        server.handle("skills/list", slow);
        interactive = t.backend.composerCommands(id);
        return false;
      });
    }
    const change = t.backend.setPermissionMode(id, "auto");
    await vi.advanceTimersByTimeAsync(5_000);
    await change;
    expect(server.count("skills/list")).toBe(state === "during refresh" ? 2 : 1);
    expect(server.closed).toBe(state === "idle" || state === "save failed");
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    server.handle("skills/list", () => skills);
    const expected = [{ name: "docs", description: "Find docs", skill: true }];
    if (interactive) expect(await interactive).toEqual(expected);
    expect(await t.backend.composerCommands(id)).toEqual(expected);
    expect(t.thread(id)).toMatchObject({ sessionId: "codex-thread", permissionMode: "auto" });
  });

  it("resumes a Codex session as it was, though new ones would get other tools", async () => {
    const servers: FakeCodexServer[] = [];
    const t = await makeProject({
      runner: (thread, hooks) => {
        const server = new FakeCodexServer({ "turn/start": () => ({ turn: { id: "turn", status: "inProgress" } }) });
        servers.push(server);
        return new CodexRunner(thread, hooks, () => server);
      },
      backend: { idleCloseMs: 0, findAgent: () => "/opt/codex" },
    });
    onTestFinished(() => t.backend.shutdown());
    vi.spyOn(t.backend["processes"], "mayRunShell").mockResolvedValue(false);
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", provider: "codex" });
    const turn = async (n: number, refreshDue = false) => {
      const server = () => servers.at(-1)!;
      await waitFor(() => servers.length === n && server().count("turn/start") === 1, "the turn");
      completeTurn(server());
      await waitFor(() => t.results(id).length === n && t.statusOf(id) === "idle", "its end");
      if (refreshDue) t.backend["deferredCatalogs"].add(t.backend["runners"].get(id)!);
      await t.backend["idleSessions"].check();
      expect(server().closed).toBe(true);
    };
    await turn(1);
    await t.backend.updateSettings({ buildSlots: 1 });
    // Again after another close, too.
    for (const n of [2, 3]) {
      t.backend.sendMessage(id, "again");
      await turn(n);
      expect(servers.at(-1)!.count("thread/start")).toBe(0);
      expect(servers.at(-1)!.last("thread/resume")).toMatchObject({ threadId: "codex-thread" });
    }
    // One whose tools were already due a refresh still gets it.
    t.backend.sendMessage(id, "again");
    await turn(4, true);
    t.backend.sendMessage(id, "again");
    await turn(5);
    expect(servers.at(-1)!.count("thread/start")).toBe(1);
  });
});
