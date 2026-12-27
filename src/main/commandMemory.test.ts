import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { BackendOptions } from "./backend";
import type { RunnerHooks } from "./runner";
import type { FakeRunnerOptions } from "../sandbox/fakeRunner";
import { FakeProcesses, processRow } from "../test/fakeProcesses";
import { makeProject, waitFor } from "../test/helpers";
import { CommandMemory } from "./commandMemory";
import type { MemoryPressure, MemorySystem } from "./machine";
import { ProcessIndex, type ProcessRow, SessionProcesses, type SessionRecord } from "./sessionProcesses";

const GB = 1024 ** 3;
const T0 = "Thu Dec 24 22:00:00 2026";
const row = (pid: number, ppid: number, pgid: number, command: string, started = T0) => processRow(pid, ppid, pgid, started, command);

/**
 * nimis (10) runs a Claude Code session (100) for thread t1 with an MCP server in its group (103), a build
 * (200, running 201 and 202) and a dev server (300, running 301), and one for t2 (500) with a build (600, 601).
 */
const machine = () => [
  row(1, 0, 1, "/sbin/launchd"),
  row(10, 1, 10, "nimis"),
  row(100, 10, 100, "/Applications/Nimis.app/claude"),
  row(103, 100, 100, "mcp-server"),
  row(200, 100, 200, "/bin/zsh"),
  row(201, 200, 200, "cargo"),
  row(202, 201, 200, "/repo/target/debug/deps/sage_wallet-6533"),
  row(300, 100, 300, "/bin/zsh"),
  row(301, 300, 300, "node"),
  row(500, 10, 500, "codex"),
  row(600, 500, 600, "/bin/zsh"),
  row(601, 600, 600, "rustc"),
  row(900, 1, 900, "Google Chrome"),
];

const child = (pid: number) => ({ pid, once: () => {} });

class FakeMemory implements MemorySystem {
  level: MemoryPressure | null = "normal";
  sizes: Record<number, number> = {};
  free = 20;
  constructor(private system: FakeProcesses) {}
  async pressure() {
    if (!this.level) throw new Error("no sysctl");
    return this.level;
  }
  async available() {
    return this.free * GB;
  }
  async resident() {
    return new Map([...this.system.rows.keys()].map((pid) => [pid, (this.sizes[pid] ?? 0) * GB]));
  }
}

async function setup(rows: ProcessRow[] = machine()) {
  const system = new FakeProcesses(rows);
  system.clock = Date.parse(`${T0} UTC`) + 60_000;
  const memory = new FakeMemory(system);
  const storage = { records: [] as SessionRecord[], load() { return this.records; }, save(r: SessionRecord[]) { this.records = structuredClone(r); } };
  const sessions = new SessionProcesses(storage, system, "now");
  await sessions.track(child(100), "t1", "claude");
  await sessions.track(child(500), "t2", "codex");
  const watch = new CommandMemory(sessions, memory, () => true);
  return { system, memory, storage, sessions, watch };
}

beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => {}));
afterEach(() => void vi.restoreAllMocks());

describe("a command's processes", () => {
  it("are everything started from one process the agent started, without the agent's own", async () => {
    const { sessions } = await setup();
    const commands = (await sessions.commands()).map((c) => [c.threadId, c.rows.map((r) => r.pid).sort((a, b) => a - b)]);
    expect(commands).toEqual([["t1", [103]], ["t1", [200, 201, 202]], ["t1", [300, 301]], ["t2", [600, 601]]]);
  });

  it("include what the shell handed to launchd, but nothing the agent runs its commands through", async () => {
    const { sessions } = await setup([
      ...machine(),
      row(203, 1, 200, "node"),
      row(104, 1, 100, "helper"),
      // A helper of Claude Code's own, and a Nimis one of its commands started, which looks after its own.
      row(105, 100, 105, "/Applications/Nimis.app/claude"),
      row(106, 105, 106, "/bin/zsh"),
      row(510, 500, 510, "/opt/codex-exec-server"),
      row(511, 510, 511, "/bin/zsh"),
      row(512, 510, 512, "/bin/zsh"),
    ]);
    const commands = (await sessions.commands()).map((c) => c.rows.map((r) => r.pid).sort((a, b) => a - b));
    expect(commands).toEqual([[103], [200, 201, 202, 203], [300, 301], [104], [106], [600, 601], [511], [512]]);
  });

  it("never include this Nimis or what it started, even in the agent's group or recorded as a session", async () => {
    // A session's shell started this Nimis (10), which started 11.
    const table = [row(1, 0, 1, "launchd"), row(100, 1, 100, "claude"), row(200, 100, 100, "zsh"), row(10, 200, 100, "nimis"), row(11, 10, 100, "node"), row(12, 1, 100, "helper")];
    const index = new ProcessIndex(table, 10);
    const record = (pid: number): SessionRecord => ({ launch: "now", pid, started: T0, threadId: "t1", provider: "claude" });
    // Its ancestors aren't touched either.
    expect(index.commandsOf(record(100))).toEqual([]);
    expect(index.commandsOf(record(10))).toEqual([]);
    const beside = new ProcessIndex([row(1, 0, 1, "launchd"), row(10, 1, 10, "nimis"), row(100, 10, 100, "claude"), row(11, 10, 100, "node"), row(12, 1, 100, "helper")], 10);
    expect(beside.commandsOf(record(100)).map((rows) => rows.map((r) => r.pid))).toEqual([[12]]);
  });

  it("leave out a server every thread shares, but not its client or one of their own", async () => {
    const { sessions } = await setup([...machine(), row(204, 201, 200, "sccache"), row(205, 204, 200, "rustc"), row(207, 206, 206, "/opt/homebrew/bin/sccache"), row(206, 204, 206, "/opt/homebrew/bin/sccache"), row(208, 207, 206, "rustc"), row(209, 201, 209, "mongod")]);
    expect((await sessions.commands())[1].rows.map((r) => r.pid).sort()).toEqual([200, 201, 202, 204, 205, 209]);
  });
});

describe("estimating memory for slots", () => {
  it("still finds a process left suspended by an old version after a crash", async () => {
    const t = await setup();
    t.storage.records = [{ launch: "before", pid: 100, started: T0, threadId: "t1", provider: "claude", held: [{ pid: 202, started: T0 }] }];
    for (const pid of [100, 200, 201]) t.system.rows.delete(pid);
    t.system.rows.get(202)!.ppid = 1;
    await new SessionProcesses(t.storage, t.system, "next").sweep();
    expect(t.system.signalled("SIGTERM")).toEqual([202]);
    expect(t.storage.records).toEqual([]);
  });

  it("knows what each command uses and when it started, also while it looks again", async () => {
    const t = await setup([...machine(), row(400, 100, 400, "make", "Thu Dec 24 22:00:30 2026")]);
    Object.assign(t.memory.sizes, { 202: 2, 301: 1, 400: 3, 601: 5 });
    const at = (time: string) => Date.parse(`Thu Dec 24 ${time} 2026 UTC`);
    const used = [["t1", "22:00:00", 0], ["t1", "22:00:00", 2], ["t1", "22:00:00", 1], ["t1", "22:00:30", 3], ["t2", "22:00:00", 5]]
      .map(([threadId, time, gb]) => ({ threadId, startedAt: at(String(time)), bytes: Number(gb) * GB }));
    await t.watch.look();
    await t.watch.look();
    expect(t.watch.used).toHaveLength(used.length);
    expect(t.watch.used).toEqual(expect.arrayContaining(used));
    const looking = t.watch.look();
    expect(t.watch.used).toHaveLength(used.length);
    await looking;
    for (const pid of [103, 200, 201, 202, 300, 301, 400, 600, 601]) t.system.rows.delete(pid);
    await t.watch.look();
    expect(t.watch.used).toEqual([]);
  });

  it("says once that it can't look, and carries on", async () => {
    const t = await setup();
    const list = t.system.list.bind(t.system);
    t.system.list = () => Promise.reject(new Error("no ps"));
    await t.watch.look();
    await t.watch.look();
    expect(vi.mocked(console.warn).mock.calls.filter(([m]) => String(m).includes("Couldn't check how much memory"))).toHaveLength(1);
    t.system.list = list;
    t.memory.sizes[202] = 20;
    await t.watch.look();
    expect(t.watch.used).toContainEqual(expect.objectContaining({ bytes: 20 * GB }));
    expect(t.system.signals).toEqual([]);
  });
});

describe("memory in the backend", () => {
  /** A thread whose session (100) runs a build (200, 201). */
  async function thread(prompt: string, options: BackendOptions = {}, fake: FakeRunnerOptions = { timeScale: 1 }) {
    const system = new FakeProcesses([row(1, 0, 1, "launchd"), row(10, 1, 10, "nimis"), row(100, 10, 100, "claude"), row(200, 100, 200, "zsh"), row(201, 200, 200, "cargo")]);
    const memory = new FakeMemory(system);
    const t = await makeProject({ backend: { processSystem: system, memorySystem: memory, ...options }, fake });
    onTestFinished(() => t.backend.shutdown());
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.runners.length === 1, "the session");
    const { hooks } = t.runners[0] as unknown as { hooks: RunnerHooks };
    await hooks.track!({ pid: 100, once: () => {} });
    const look = () => t.backend["commandMemory"].look();
    const notes = () => t.backend.getEvents(id).flatMap(({ event }) => (event.kind === "user" && event.fromNimis ? [event.text] : []));
    return { ...t, id, system, memory, hooks, look, notes };
  }

  it("leaves even oversized commands and their threads alone at every pressure level", async () => {
    const t = await thread("slow");
    t.memory.sizes[201] = 100;
    for (const [level, warn] of [["normal", false], ["raised", true], ["critical", true], [null, true], ["normal", true]] as const) {
      t.memory.level = level;
      await t.look();
      await t.backend["machine"].read();
      const { memoryWarning } = await t.backend.getComputerStats();
      expect(!!memoryWarning).toBe(process.platform === "darwin" && warn);
      expect(t.system.signals).toEqual([]);
      expect(t.notes()).toEqual([]);
      expect(t.hooks.note?.("worker", { id: "build", background: false, ms: 60_000 })).toBeUndefined();
      expect(t.backend.getQueue(t.id).items).toEqual([]);
    }
  });

  /** A second thread, both with slots to take turns with. */
  async function second(t: Awaited<ReturnType<typeof thread>>) {
    await t.backend.updateSettings({ buildSlots: 2 });
    const other = await t.backend.createThread({ projectId: t.project.id, prompt: "slow", workspace: "local", permissionMode: "bypassPermissions" });
    expect(await t.backend.requestSlot(t.id, "npm test", null)).toMatchObject({ granted: true });
    return other.id;
  }
  const holders = (t: Awaited<ReturnType<typeof thread>>) => t.backend.slots.state().held.map((h) => h.threadId);

  it("takes what its run already uses off what its slot may still need", async () => {
    const t = await thread("slow", {}, { timeScale: 4 });
    const other = await second(t);
    // Enough for one more run, but not also for what the first may yet take.
    t.memory.free = 5;
    await t.backend["machine"].read();
    const waiting = t.backend.requestSlot(other, "npm test", null);
    expect(t.backend.slots.state().waiting).toMatchObject([{ reason: "waiting for memory" }]);
    // What ran before it got the slot isn't its run.
    t.memory.sizes[201] = 3.5;
    await t.look();
    await t.backend["machine"].read();
    expect(holders(t)).toEqual([t.id]);
    const started = new Date(Date.now()).toUTCString().replace(" GMT", "");
    for (const r of [row(210, 100, 210, "zsh", started), row(211, 210, 210, "cargo", started)]) t.system.rows.set(r.pid, r);
    t.memory.sizes[211] = 3.5;
    await t.look();
    await t.backend["machine"].read();
    expect(await waiting).toMatchObject({ granted: true });
    expect(holders(t)).toEqual([t.id, other]);
  });

  it("gives a waiting thread its slot by itself once there's memory, and reads that only for slots", async () => {
    const t = await thread("slow", { memoryTimer: true }, { timeScale: 4 });
    const machine = t.backend["machine"] as unknown as { timer: unknown; needed: () => boolean };
    expect(machine.needed()).toBe(false);
    const other = await second(t);
    expect(machine.needed()).toBe(true);
    t.memory.free = 1;
    await t.backend["machine"].read();
    const waiting = t.backend.requestSlot(other, "npm test", null);
    expect(holders(t)).toEqual([t.id]);
    t.memory.free = 20;
    expect(await waiting).toMatchObject({ granted: true });
    expect(holders(t)).toEqual([t.id, other]);
    expect(machine.timer).not.toBeNull();
    await t.backend.shutdown();
    expect(machine.timer).toBeNull();
    expect(machine.needed()).toBe(false);
  });

  it("only samples command sizes for held slots and stops on shutdown", async () => {
    const t = await thread("slow", { memoryTimer: true }, { timeScale: 4 });
    const read = vi.spyOn(t.memory, "resident");
    const watch = t.backend["commandMemory"] as unknown as { timer: unknown; needed: () => boolean };
    expect(watch.needed()).toBe(false);
    await second(t);
    expect(watch.needed()).toBe(true);
    await waitFor(() => read.mock.calls.length > 0, "a slot memory reading");
    expect(t.system.signals).toEqual([]);
    await t.backend.shutdown();
    expect(watch.timer).toBeNull();
  });
});
