// Finding the ports a thread's commands listen on (see devServers.ts): lsof's output, the watch, and
// the backend showing them on the thread, with a fake process table and port lister.

import { afterEach, describe, expect, it } from "vitest";
import type { Thread } from "@shared/types";
import { FakeProcesses, processRow } from "../test/fakeProcesses";
import { makeProject, waitFor } from "../test/helpers";
import { DevServerWatch, parseLsof } from "./devServers";
import type { RunnerHooks } from "./runner";
import { SessionProcesses } from "./sessionProcesses";

const T0 = "Mon Dec 14 23:00:00 2026";

describe("parseLsof", () => {
  it("reads each process's listening ports, once each, from loopback and wildcard addresses", () => {
    const output = ["p101", "f20", "n*:5173", "f21", "n[::1]:5173", "p102", "f9", "n127.0.0.1:6006", "f10", "n192.168.1.4:7000", "n[::]:8080", ""].join("\n");
    expect(parseLsof(output)).toEqual(new Map([[101, [5173]], [102, [6006, 8080]]]));
  });

  it("ignores empty and malformed output", () => {
    expect(parseLsof("")).toEqual(new Map());
    expect(parseLsof("n*:80\npabc\nn*:81\np5\nn*:0\nn*:99999\nnnonsense")).toEqual(new Map());
  });
});

describe("SessionProcesses.threadProcesses", () => {
  it("finds what each thread's session runs, without the agent process itself", async () => {
    const system = new FakeProcesses([
      processRow(10, 1, 10, T0, "nimis"),
      processRow(100, 10, 100, T0, "claude"),
      processRow(101, 100, 101, T0, "zsh"),
      processRow(102, 101, 101, T0, "vite"),
      processRow(200, 10, 200, T0, "codex"),
      processRow(300, 1, 300, T0, "unrelated"),
    ]);
    const processes = new SessionProcesses({ load: () => [], save: () => {} }, system);
    expect(processes.tracking).toBe(false);
    await processes.track({ pid: 100, once: () => {} }, "a", "claude");
    await processes.track({ pid: 200, once: () => {} }, "b", "codex");
    expect(processes.tracking).toBe(true);
    const found = await processes.threadProcesses();
    expect(found.get("a")?.sort()).toEqual([101, 102]);
    expect(found.has("b")).toBe(false);
  });
});

describe("DevServerWatch", () => {
  it("reports threads whose ports change, and clears them when the process or session stops", async () => {
    const source = { tracking: true, threads: new Map([["a", [101, 102]], ["b", [201]]]), async threadProcesses() { return this.threads; } };
    let listening = new Map([[102, [5173, 3000]], [201, [6006]]]);
    const asked: number[][] = [];
    const changed: string[] = [];
    const watch = new DevServerWatch(source, async (pids) => (asked.push(pids), listening), (id) => changed.push(id));
    await watch.poll();
    expect(asked).toEqual([[101, 102, 201]]);
    expect(watch.get("a")).toEqual([3000, 5173]);
    expect(watch.get("b")).toEqual([6006]);
    expect(changed).toEqual(["a", "b"]);
    // Nothing changed: nothing to tell.
    await watch.poll();
    expect(changed).toEqual(["a", "b"]);
    // a's dev server stops.
    listening = new Map([[201, [6006]]]);
    await watch.poll();
    expect(watch.get("a")).toBeUndefined();
    expect(changed).toEqual(["a", "b", "a"]);
    // Every session ends: no process table or lsof needed to clear b.
    source.tracking = false;
    await watch.poll();
    expect(watch.get("b")).toBeUndefined();
    expect(changed).toEqual(["a", "b", "a", "b"]);
    expect(asked).toHaveLength(3);
  });

  it("keeps the last ports when a look fails", async () => {
    let fail = false;
    const source = { tracking: true, threadProcesses: async () => new Map([["a", [101]]]) };
    const changed: string[] = [];
    const watch = new DevServerWatch(source, async () => {
      if (fail) throw new Error("lsof failed");
      return new Map([[101, [5173]]]);
    }, (id) => changed.push(id));
    await watch.poll();
    fail = true;
    const warn = console.warn;
    console.warn = () => {};
    try {
      await watch.poll();
    } finally {
      console.warn = warn;
    }
    expect(watch.get("a")).toEqual([5173]);
    expect(changed).toEqual(["a"]);
  });
});

describe("a thread's listening ports", () => {
  let shutdown: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await shutdown?.();
    shutdown = undefined;
  });

  it("show on the thread while its session's dev server runs, and go when it stops", async () => {
    const system = new FakeProcesses([
      processRow(1, 0, 1, T0),
      processRow(10, 1, 10, T0, "nimis"),
      processRow(100, 10, 100, T0, "claude"),
      processRow(101, 100, 101, T0, "zsh"),
      processRow(102, 101, 101, T0, "vite"),
    ]);
    const listening = new Map([[102, [5173]]]);
    const updates: Thread[] = [];
    const t = await makeProject({
      backend: { processSystem: system, listPorts: async (pids) => new Map([...listening].filter(([pid]) => pids.includes(pid))), devServerPollMs: 20 },
      fake: { timeScale: 1 },
      onEvent: (e) => void (e.type === "thread-updated" && updates.push(e.thread)),
    });
    shutdown = () => t.backend.shutdown();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "slow", workspace: "local" });
    await waitFor(() => t.runners.length === 1, "the session");
    await (t.runners[0] as unknown as { hooks: RunnerHooks }).hooks.track!({ pid: 100, once: () => {} });
    await waitFor(() => t.backend.getThread(thread.id)?.listeningPorts?.[0] === 5173, "the port to show");
    expect(t.backend.listThreads().find((x) => x.id === thread.id)?.listeningPorts).toEqual([5173]);
    expect(updates.some((u) => u.id === thread.id && u.listeningPorts?.[0] === 5173)).toBe(true);
    // Never written to the database.
    expect(t.store.getThread(thread.id)?.listeningPorts).toBeUndefined();
    // The dev server stops.
    system.rows.delete(102);
    listening.clear();
    await waitFor(() => t.backend.getThread(thread.id)?.listeningPorts === undefined, "the port to go");
    expect(updates.at(-1)?.listeningPorts).toBeUndefined();
  });
});

describe("lsofPorts", () => {
  it.skipIf(process.platform === "win32")("finds a real server's port, even alongside processes that listen on nothing", async () => {
    const { createServer } = await import("node:net");
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const { lsofPorts } = await import("./devServers");
      const found = await lsofPorts([process.pid, 1]);
      expect(found.get(process.pid)).toContain(port);
    } finally {
      server.close();
    }
  });
});
