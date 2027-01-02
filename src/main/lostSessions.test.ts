// Threads whose session is gone: deleted by Claude Code, or ended while Nimis couldn't save that it had.

import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Thread } from "@shared/types";
import { buildItems } from "../renderer/src/timelineItems";
import { FakeRunner } from "../sandbox/fakeRunner";
import { claudeHome } from "../test/claudeSessions";
import { makeBackend, makeProject, waitFor } from "../test/helpers";
import { FakeCodexServer } from "./codex/fakeServer";
import { CodexRunner } from "./codex/runner";
import type { Store } from "./db";
import type { AgentInput, RunnerHooks } from "./runner";
import { claudeEvents } from "./claude/events";

afterEach(() => void vi.unstubAllEnvs());

describe("a thread whose Claude session was deleted", () => {
  it("carries on in a new session with its conversation, instead of failing every time", async () => {
    const gone = new Set<string>();
    const started: { session: string | null; fresh?: boolean }[] = [];
    const sent: AgentInput[] = [];
    const t = await makeProject({
      runner: (thread, hooks) => {
        started.push({ session: thread.sessionId, fresh: hooks.freshSession });
        const runner = new FakeRunner(thread, hooks, { timeScale: 0.02 });
        const send = runner.send.bind(runner);
        runner.send = (input, uuid, priority) => {
          sent.push(input);
          send(input, uuid, priority);
        };
        return runner;
      },
      backend: { sessionGone: (id) => gone.has(id) },
    });
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "remember the teapot", workspace: "local" });
    await waitFor(() => t.statusOf(id) === "idle", "the first turn");
    const old = t.thread(id)!.sessionId!;
    await t.backend.settleThread(id);
    gone.add(old);

    t.backend.sendMessage(id, "what was it?");
    await waitFor(() => t.results(id).length === 2 && t.statusOf(id) === "idle", "the turn in the new session");
    expect(started).toEqual([{ session: null, fresh: false }, { session: null, fresh: true }]);
    expect(t.thread(id)!.sessionId).not.toBe(old);
    // The new session is told what was said before, and gets the message once.
    expect(sent[1].text).toContain("remember the teapot");
    expect(sent[1].text.split("what was it?")).toHaveLength(2);
    expect(buildItems(t.backend.getEvents(id)).filter((i) => i.kind === "event" && i.heading === "Continued in a new session")).toHaveLength(1);
    expect(t.eventKinds(id)).not.toContain("error");

    // Only once: the next message goes to the new session as it is.
    t.backend.sendMessage(id, "thanks");
    await waitFor(() => t.results(id).length === 3, "the next turn");
    expect(sent[2].text).toBe("thanks");
    expect(started).toHaveLength(2);
    await t.backend.shutdown();
  });

  it("looks for an added account's session in that account's folder", async () => {
    const sessions: (string | null)[] = [];
    claudeHome();
    const t = await makeProject({ runner: (thread: Thread, hooks: RunnerHooks) => {
      sessions.push(thread.sessionId);
      return new FakeRunner(thread, hooks, { timeScale: 0.02 });
    }, backend: { sessionGone: undefined } });
    const work = t.backend.addAccount("claude", "Work");
    await t.backend.checkAccount(work);
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", account: work });
    await waitFor(() => t.statusOf(id) === "idle", "the first turn");
    const session = randomUUID();
    const folder = join(t.backend["accounts"].readable(work)!, "projects", "any");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${session}.jsonl`), "{}\n");
    t.store.updateThread(id, { sessionId: session });
    await t.backend.settleThread(id);
    t.backend.sendMessage(id, "again");
    await waitFor(() => t.results(id).length === 2, "the next turn");
    expect(sessions).toEqual([null, session]);
    expect(t.eventKinds(id)).not.toContain("handoff");
    await t.backend.shutdown();
  });

  it("leaves a session that's still there alone, also once started with another Claude Code home", async () => {
    const sessions: (string | null)[] = [];
    // The real check, on transcripts in a stand-in for ~/.claude.
    const home = claudeHome();
    const t = await makeProject({ runner: (thread: Thread, hooks: RunnerHooks) => {
      sessions.push(thread.sessionId);
      return new FakeRunner(thread, hooks, { timeScale: 0.02 });
    }, backend: { sessionGone: undefined } });
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(id) === "idle", "the first turn");
    const transcript = home.write(t.dir, (s) => void s.user("hello"));
    t.store.updateThread(id, { sessionId: transcript.id });
    const again = async (text: string) => {
      const turns = t.results(id).length;
      await t.backend.settleThread(id);
      t.backend.sendMessage(id, text);
      await waitFor(() => t.results(id).length > turns && t.statusOf(id) === "idle", text);
    };
    await again("same home");
    t.store.updateThread(id, { sessionId: transcript.id });
    claudeHome().write(t.dir, (s) => void s.user("another session"));
    await again("another home");
    expect(sessions).toEqual([null, transcript.id, transcript.id]);
    expect(t.eventKinds(id)).not.toContain("handoff");

    t.store.updateThread(id, { sessionId: transcript.id });
    rmSync(transcript.path);
    await again("deleted");
    expect(sessions.at(-1)).toBeNull();
    expect(t.eventKinds(id)).toContain("handoff");
    await t.backend.shutdown();
  });

  it("gets a message sent before its lost tasks were resumed once", async () => {
    const first = await makeProject();
    const { id } = await first.backend.createThread({ projectId: first.project.id, prompt: "remember the teapot", workspace: "local" });
    await waitFor(() => first.statusOf(id) === "idle", "the first turn");
    first.store.setSetting("backgroundTasks", { [id]: { tasks: [{ id: "dev", type: "command", description: "Run the dev server" }] } });
    await first.backend.shutdown();
    const sent: string[] = [];
    const second = await makeBackend(first.dir, { runner: (thread, hooks) => {
      const runner = new FakeRunner(thread, hooks, { timeScale: 0.02 });
      const send = runner.send.bind(runner);
      runner.send = (input, uuid, priority) => {
        sent.push(input.text);
        send(input, uuid, priority);
      };
      return runner;
    }, backend: { sessionGone: () => true } });
    second.backend.sendMessage(id, "what was it?");
    await second.backend.resumeInterrupted();
    await waitFor(() => sent.length >= 2, "both messages");
    expect(sent.join("\n")).toContain("remember the teapot");
    expect(sent.join("\n").split("what was it?")).toHaveLength(2);
    await second.backend.shutdown();
  });
});

describe("a session that ends while nothing can be saved", () => {
  /** Refuses writes, as a full disk does. */
  const refuseWrites = (store: Store, on: boolean) => (store as unknown as { db: { exec(sql: string): void } }).db.exec(`PRAGMA query_only = ${on ? "ON" : "OFF"}`);
  const reply = (text: string) => ({ type: "record" as const, event: { kind: "reply" as const, id: text, blocks: [{ type: "text" as const, text }] } });

  it.each(["by itself", "on Stop"])("ends the turn %s once writes work again", async (how) => {
    let hooks!: RunnerHooks;
    let sessions = 0;
    const commandStarted = { uuid: "u", session_id: "s", type: "system", subtype: "task_started", task_id: "dev", tool_use_id: "toolu_dev", description: "Run the dev server", task_type: "local_bash", is_backgrounded: true };
    const t = await makeProject({
      runner: (_thread, given) => {
        sessions++;
        hooks = given;
        return {
          // As ClaudeRunner does: what the backend throws ends the session.
          send: () => {}, interrupt: async () => {}, setPermissionMode: async (mode) => mode, readFile: async () => null, setEffort: async () => {}, setModel: async () => {},
          stopTask: async () => {}, backgroundTask: async () => false, stop: async () => given.onExit(null),
        };
      },
      backend: { exitRetryMs: how === "on Stop" ? 60_000 : 30 },
    });
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "work", workspace: "local" });
    await waitFor(() => t.statusOf(id) === "running", "the turn to start");
    for (const event of claudeEvents(commandStarted)) hooks.onEvent(event);
    expect(t.backend.liveTasks()[id]?.taskIds).toEqual(["dev"]);
    refuseWrites(t.store, true);
    let error: Error | undefined;
    try {
      hooks.onEvent(reply("lost"));
    } catch (err) {
      error = err as Error;
    }
    expect(error).toBeDefined();
    hooks.onExit(error!);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(t.statusOf(id)).toBe("running");

    refuseWrites(t.store, false);
    if (how === "on Stop") await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "error", "the turn to end", 2000);
    expect(t.thread(id)!.error).toBe(error!.message);
    expect(t.eventKinds(id).filter((k) => k === "error")).toHaveLength(1);
    // Windows and other devices hear that its command ended too.
    expect(t.events.findLast((e) => e.type === "tasks-changed" && e.threadId === id)).toMatchObject({ taskIds: [] });
    // It works again: a new message starts a session.
    t.backend.sendMessage(id, "carry on");
    expect(sessions).toBe(2);
    await t.backend.shutdown();
  });

  it.each([false, true])("ends only the Codex session it happened to (approval open: %s)", async (asking) => {
    const server = new FakeCodexServer();
    const t = await makeProject({ runner: (th, hooks) => new CodexRunner(th, hooks, () => server, async () => []), backend: { findAgent: () => "/opt/codex", exitRetryMs: 30 } });
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local", provider: "codex" });
    await waitFor(() => server.count("turn/start") === 1, "the turn");
    if (asking) {
      server.request("item/commandExecution/requestApproval", { threadId: "codex-thread", turnId: "u", itemId: "c1", command: "ls", reason: "Outside the sandbox." });
      await waitFor(() => t.statusOf(id) === "awaiting-approval", "the approval");
    }
    refuseWrites(t.store, true);
    // Thrown from here, it would end the whole backend.
    expect(() => server.notify("item/completed", { threadId: "codex-thread", item: { id: "one", type: "agentMessage", text: "a reply" } })).not.toThrow();
    // An error in an abort listener surfaces later, as an uncaught one, which fails the test run.
    await new Promise((resolve) => setTimeout(resolve, 50));
    refuseWrites(t.store, false);
    await waitFor(() => t.statusOf(id) === "error", "the turn to end");
    expect(t.thread(id)!.error).toMatch(/readonly/);
    expect(server.closed).toBe(true);
    await t.backend.shutdown();
  });
});
