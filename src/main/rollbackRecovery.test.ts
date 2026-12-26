import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { withSenderNote } from "@shared/threadRefs";
import { forkFakeSession } from "../sandbox/fakeRunner";
import { commit, sh, waitFor } from "../test/helpers";
import { githubLink } from "./links";
import { nimisMcp } from "./mcp";
import { KEEP_MS } from "./turnSnapshots";
import { MODELS, read, refused, setup, write } from "../test/rollbackSetup";

describe("around a rollback", { timeout: 90_000 }, () => {
  it("keeps queued messages, and those sent meanwhile, until the user resumes them", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    t.forkSession.mockImplementationOnce(() => {
      t.backend.sendMessage(id, "sent meanwhile");
      return forkFakeSession();
    });
    await t.rollBack(id, t.points(id)[0].seq);
    expect(t.queued(id)).toEqual(["sent meanwhile"]);
    expect(t.backend.getQueue(id).paused).toMatch(/rolled back. Resume/);
    expect(t.statusOf(id)).toBe("idle");
    await t.undo(id);
    expect(t.queued(id)).toEqual(["sent meanwhile"]);
    t.backend.resumeQueue(id);
    await t.idle(id, 3);
    expect(t.sent.at(-1)).toBe("sent meanwhile");
  });

  it("keeps a queue a failure paused waiting for the user once it rolls back, whatever succeeds later", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    t.backend.sendMessage(id, "slow apierror");
    t.backend.sendMessage(id, "queued");
    await waitFor(() => t.statusOf(id) === "error", "failed");
    expect(t.backend.getQueue(id).paused).toMatch(/continues/);
    await t.rollBack(id, t.points(id)[0].seq);
    await t.turn(id, write("a.txt", "three\n"));
    expect(t.statusOf(id)).toBe("idle");
    expect(t.queued(id)).toEqual(["queued"]);
    expect(t.backend.getQueue(id).paused).toMatch(/rolled back. Resume/);
  });

  it("lets only what the user typed mention files and run commands, in the queue it kept and after its note", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, (cwd) => void commit(cwd, "b.txt", "b\n", "Use @types/node"));
    t.backend.sendUserMessage(id, "slow work");
    t.backend.sendUserMessage(id, "Read @a.txt");
    t.backend.sendMessage(id, withSenderNote("/review @b.txt", id), id);
    t.backend.sendUserMessage(id, "/review @a.txt");
    expect(t.queued(id)).toHaveLength(3);
    await t.backend.interruptThread(id, { pauseQueue: true });
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    await t.rollBack(id, t.points(id)[0].seq);
    expect(t.queued(id)).toHaveLength(3);
    const before = t.plain.length;
    t.backend.resumeQueue(id);
    await waitFor(() => t.plain.length === before + 3 && t.statusOf(id) === "idle", "the queue");
    const [first, second, third] = t.plain.slice(before);
    // The note quotes a commit an agent named.
    expect(first).toMatch(/rolled this thread back to here[\s\S]*Use @ types\/node[\s\S]*Read @a\.txt$/);
    expect(second).toMatch(/^ \/review @ b\.txt/);
    expect(third).toBe("/review @a.txt");
  });

  it("goes by the input that's left to tell who led to the thread's work", async () => {
    const t = await setup();
    const id = await t.start();
    const first = t.store.directInputAt(id);
    expect(first).not.toBeNull();
    t.backend.sendUserMessage(id, "second");
    await t.idle(id, 2);
    expect(t.store.directInputAt(id)).toBeGreaterThan(first!);
    t.store.appendEvent(id, { kind: "user", text: "CI failed", fromUpdates: true });
    expect(t.store.lastInputFromUpdates(id)).toBe(true);
    // What the backend remembers of a turn the session started on those updates.
    const origin = t.backend as unknown as { reportOrigins: Map<string, object>; fromUpdates(id: string): boolean; directTurn(id: string): boolean };
    origin.reportOrigins.set(id, { directAt: null, fromUpdates: true });
    const told = () => [origin.fromUpdates(id), origin.directTurn(id)];
    expect(told()).toEqual([true, false]);
    await t.rollBack(id, t.points(id)[0].seq);
    expect(t.store.directInputAt(id)).toBe(first);
    expect(t.store.lastInputFromUpdates(id)).toBe(false);
    expect(told()).toEqual([false, true]);
  });

  it("still counts the usage of undone turns toward their PRs", async () => {
    const t = await setup({ fake: { turnCost: false } });
    const id = await t.start(write("a.txt", "one\n"));
    t.store.saveLink({ ...githubLink("o/r", "github-pr", 1), id: "l", threadId: id, role: "implementing", source: "auto", title: "PR", state: "open", pr: null, createdAt: Date.now(), updatedAt: Date.now(), dismissed: false });
    await t.turn(id, write("a.txt", "two\n"));
    const used = () => (t.store as unknown as { db: DatabaseSync }).db.prepare("SELECT provider, model, cost_usd FROM turn_usage WHERE thread_id = ? ORDER BY at").all(id);
    const before = used();
    expect(before).toHaveLength(2);
    await t.rollBack(id, t.points(id)[0].seq);
    expect(used()).toEqual(before);
    expect(t.store.findLink(id, "o/r#1")).toMatchObject({ state: "open", dismissed: false });
    await t.turn(id);
    // The copied session's cost starts again, so its turn isn't charged for the ones before it.
    expect(used()).toHaveLength(3);
    expect(used()[2].cost_usd).toBeCloseTo(Number(before[1].cost_usd));
    t.store.saveLink({ ...t.store.findLink(id, "o/r#1")!, state: "merged", updatedAt: Date.now() + 1 });
    const [pr] = t.backend.getPrOutcomes(0);
    expect(pr.work.reduce((sum, w) => sum + w.amount, 0)).toBeCloseTo(used().reduce((sum, u) => sum + Number(u.cost_usd), 0));
  });

  it("puts everything back if it fails partway", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    write("staged.txt", "x\n")(t.cwd(id));
    sh(t.cwd(id), "add", "staged.txt");
    const before = t.state(id);
    vi.spyOn(t.store, "rollBack").mockImplementationOnce(() => {
      expect(read(t.cwd(id), "a.txt")).toBe("one\n");
      throw new Error("The disk is full.");
    });
    await expect(t.rollBack(id, t.points(id)[0].seq)).rejects.toThrow("Rolling back failed, and everything is as it was. The disk is full.");
    expect(t.state(id)).toEqual(before);
    await t.rollBack(id, t.points(id)[0].seq);
    expect(read(t.cwd(id), "a.txt")).toBe("one\n");
  });

  it("says so in the timeline, and can be undone, if it can't put everything back", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, (cwd) => ["a.txt", "b.txt"].forEach((f) => write(f, "two\n")(cwd)));
    const { sessionId } = t.thread(id)!;
    vi.spyOn(t.store, "rollBack").mockImplementationOnce(() => {
      write("a.txt", "half wri")(t.cwd(id));
      throw new Error("The disk is full.");
    });
    t.forkSession.mockImplementationOnce(() => {
      t.backend.sendMessage(id, "sent meanwhile");
      return forkFakeSession();
    });
    await expect(t.rollBack(id, t.points(id)[0].seq)).rejects.toThrow(/You can undo this from the timeline. Rolling back stopped partway.*The disk is full/);
    expect(t.rolledBack(id)).toMatchObject([{ cutShort: expect.stringContaining("The disk is full.") }]);
    expect(t.thread(id)?.sessionId).toBe(sessionId);
    // It would run on half-restored files.
    expect(t.queued(id)).toEqual(["sent meanwhile"]);
    expect(t.backend.getQueue(id).paused).toMatch(/Undo it first/);
    // Windows were told while what Undo needs was still being recorded.
    const shown = t.events.findLast((e) => e.type === "queue-updated" && e.queue.threadId === id);
    expect(shown).toMatchObject({ queue: { paused: expect.stringMatching(/Undo it first/) } });
    await t.undo(id);
    expect([read(t.cwd(id), "a.txt"), read(t.cwd(id), "b.txt")]).toEqual(["two\n", "two\n"]);
    t.backend.resumeQueue(id);
    await t.idle(id, 3);
    expect(t.sent.at(-1)).toBe("sent meanwhile");
  });

  it("has kept what it needs for Undo before it writes any file", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    const turns = t.backend["turns"];
    const hold = turns.hold.bind(turns);
    const seen: unknown[] = [];
    vi.spyOn(turns, "hold").mockImplementation(async (...args) => {
      await hold(...args);
      // With a ref, so git keeps it.
      const kept = t.refs(id).map((ref) => sh(t.cwd(id), "rev-parse", ref));
      seen.push(read(t.cwd(id), "a.txt"), t.store.brokenRollbacks(), kept.includes(t.store.turnSnapshot(id, 0)!.start!));
    });
    await t.rollBack(id, t.points(id)[0].seq);
    expect(seen).toEqual(["two\n", [id], true]);
    expect([read(t.cwd(id), "a.txt"), t.store.brokenRollbacks()]).toEqual(["one\n", []]);
  });

  it.each(["the user", "an agent the user asked"])("goes on from half-restored files if %s resumes the queue", async (who) => {
    const t = await setup();
    const agent = await t.start(undefined, { workspace: "worktree" });
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    write("mine.txt", "before\n")(t.cwd(id));
    vi.spyOn(t.store, "rollBack").mockImplementationOnce(() => {
      write("a.txt", "half wri")(t.cwd(id));
      write("mine.txt", "before\n")(t.cwd(id));
      throw new Error("The disk is full.");
    });
    await expect(t.rollBack(id, t.points(id)[0].seq)).rejects.toThrow(/stopped partway/);
    t.backend.sendMessage(id, "go on");
    t.backend.sendMessage(id, "and then this");
    expect(t.results(id)).toHaveLength(2);
    if (who === "the user") t.backend.resumeQueue(id);
    else {
      const tools = nimisMcp(t.backend, agent);
      const { revision } = JSON.parse((await tools.call("get_queue", { threadId: id })).content[0].text);
      const resume = (userRequested: boolean) => tools.call("resume_queue", { threadId: id, revision, userRequested });
      expect((await resume(false)).content[0].text).toMatch(/did not create this pause/);
      const resumed = await resume(true);
      expect(resumed.isError, resumed.content[0].text).toBeFalsy();
    }
    await t.idle(id, 4);
    expect(t.sent.slice(-2)).toEqual(["go on", "and then this"]);
    await expect(t.preview(id, t.rolledBack(id)[0].seq)).resolves.toMatchObject({ blocked: expect.stringMatching(/moved on/) });
    // The half-written one isn't as Nimis or the thread left it either.
    expect(await t.preview(id, t.points(id)[0].seq)).toMatchObject({ blocked: null, between: ["a.txt", "mine.txt"] });
  });

  it.each(["a queued message was sent by itself", "its record expired"])("doesn't tell the user to undo once %s", async (why) => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    vi.spyOn(t.store, "rollBack").mockImplementationOnce(() => {
      write("a.txt", "half wri")(t.cwd(id));
      throw new Error("The disk is full.");
    });
    await expect(t.rollBack(id, t.points(id)[0].seq)).rejects.toThrow(/stopped partway/);
    const [{ seq }] = t.rolledBack(id);
    t.backend.sendMessage(id, "go on");
    t.backend.sendMessage(id, "and then this");
    expect(t.backend.getQueue(id).paused).toMatch(/Undo it first/);
    if (why === "its record expired") {
      t.store.saveTurnSnapshot({ ...t.store.turnSnapshot(id, seq)!, at: Date.now() - KEEP_MS - 1 });
      t.backend["turns"].clean();
      await t.backend.turnsRecorded();
      expect(t.queued(id)).toEqual(["go on", "and then this"]);
    } else {
      await t.backend.sendQueuedMessage(t.backend.getQueue(id).items[0].id, "now");
      await t.idle(id, 3);
      expect(t.queued(id)).toEqual(["and then this"]);
    }
    expect((await t.preview(id, seq)).blocked).toMatch(/moved on|no longer kept/);
    if (why === "a queued message was sent by itself") {
      const shown = t.events.findLast((e) => e.type === "queue-updated" && e.queue.threadId === id);
      expect(shown).toMatchObject({ queue: { paused: expect.stringMatching(/can't be undone now/) } });
    }
    expect(t.backend.getQueue(id).paused).toBe("Rolling back stopped partway and can't be undone now. Resume to go on with the files as they are.");
    t.backend.resumeQueue(id);
    await t.idle(id, 4);
    expect(t.sent.at(-1)).toBe("and then this");
  });

  it("is done, and can be undone, though git couldn't keep a record of what it changed", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const folder = join(sh(t.cwd(id), "rev-parse", "--path-format=absolute", "--git-common-dir"), "refs/nimis/checkpoints", id);
    const release = vi.spyOn(t.store, "rollBack").mockImplementationOnce((...args) => {
      release.mockRestore();
      // Nothing can be written there from now on.
      chmodSync(folder, 0o555);
      return t.store.rollBack(...args);
    });
    await t.rollBack(id, t.points(id)[0].seq);
    chmodSync(folder, 0o755);
    expect(warned).toHaveBeenCalledWith(expect.stringMatching(/Couldn't record the rollback/));
    warned.mockRestore();
    expect(read(t.cwd(id), "a.txt")).toBe("one\n");
    await t.undo(id);
    expect(read(t.cwd(id), "a.txt")).toBe("two\n");
  });

  it("lets nothing run on half-restored files, nor another rollback start from them", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    const [point] = t.points(id);
    vi.spyOn(t.store, "rollBack").mockImplementationOnce(() => {
      write("a.txt", "half wri")(t.cwd(id));
      throw new Error("The disk is full.");
    });
    await expect(t.rollBack(id, point.seq)).rejects.toThrow(/stopped partway/);
    expect(t.thread(id)).toMatchObject({ status: "error", error: expect.stringContaining("The disk is full.") });
    await refused(t, id, point.seq, /stopped partway. Undo that first/);
    // Neither a new session nor a notice makes the files whole.
    expect(t.backend.previewProviderSwitch(id, "codex").blocked).toMatch(/stopped partway. Undo that first/);
    await expect(t.backend.switchProvider(id, { provider: "codex" })).rejects.toThrow(/Undo that first/);
    await expect(t.backend.commitAndPr(id, { commitMessage: "x", title: "x", body: "", draft: false })).rejects.toThrow(/Undo that first/);
    t.store.appendEvent(id, { kind: "error", text: "acme/app#1 still conflicts after three attempts." });
    // Nothing was queued then, so there was no queue to pause.
    expect(t.backend.getQueue(id).paused).toBeNull();
    t.backend["deliverMessage"](id, "From Nimis: checks failed.", { unsnooze: false, note: true });
    t.backend.sendMessage(id, "and this");
    expect(t.queued(id)).toEqual(["From Nimis: checks failed.", "and this"]);
    expect(t.backend.getQueue(id).paused).toMatch(/Undo it first/);
    expect(() => t.backend["deliverMessage"](id, "now", { unsnooze: false, steer: true })).not.toThrow();
    expect(t.queued(id)).toHaveLength(3);
    expect(t.results(id)).toHaveLength(2);
    await t.undo(id);
    expect(t.thread(id)).toMatchObject({ status: "idle", error: null });
    expect(read(t.cwd(id), "a.txt")).toBe("two\n");
    expect(t.results(id)).toHaveLength(2);
    t.backend.resumeQueue(id);
    await t.idle(id, 5);
    // Then it's an ordinary thread again.
    await t.turn(id, undefined, "straight to the agent");
  });

  it("keeps the first Undo if Nimis closed during it", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    write("mine.txt", "edited since\n")(t.cwd(id));
    const { sessionId } = t.thread(id)!;
    t.forkSession.mockImplementationOnce(() => {
      t.backend.sendMessage(id, "waiting");
      return forkFakeSession();
    });
    await t.rollBack(id, t.points(id)[0].seq);
    expect(t.backend.getQueue(id).paused).toMatch(/was rolled back/);
    await t.backend.switchProvider(id, { provider: "codex", model: MODELS.codex });
    vi.spyOn(t.store, "undoRollback").mockImplementationOnce(() => {
      throw new Error("Killed.");
    });
    vi.spyOn(t.backend["turns"], "release").mockResolvedValue();
    await expect(t.undo(id)).rejects.toThrow("Killed.");
    write("a.txt", "two\n")(t.cwd(id));
    await t.backend.shutdown();

    const u = await setup({ dir: t.dir });
    await u.backend.turnsRecorded();
    const [first, stopped] = u.rolledBack(id);
    expect(stopped.cutShort).toMatch(/Nimis closed while/);
    await refused(u, id, first.seq, /stopped partway. Undo that first/);
    expect([u.queued(id), u.backend.getQueue(id).paused]).toEqual([["waiting"], expect.stringMatching(/Undo it first/)]);
    // The thread stays where it was, on the provider it was switched to.
    expect(await u.preview(id, stopped.seq)).toMatchObject({ blocked: null, returnsTo: null });
    await u.undo(id);
    expect([read(u.cwd(id), "a.txt"), read(u.cwd(id), "mine.txt"), u.thread(id)?.provider]).toEqual(["one\n", null, "codex"]);
    expect(await u.preview(id, first.seq)).toMatchObject({ blocked: null, returnsTo: "claude" });
    await u.rollBack(id, first.seq);
    expect([read(u.cwd(id), "a.txt"), read(u.cwd(id), "mine.txt"), u.thread(id)?.sessionId]).toEqual(["two\n", "edited since\n", sessionId]);
    await u.turn(id, undefined, "carry on");
    expect(u.sent).toEqual(["carry on"]);
  });

  it("can be undone after a commit, without staging anything, and if what it changed couldn't be recorded", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    const cwd = t.cwd(id);
    await t.turn(id, write("a.txt", "two\n"));
    sh(cwd, "add", "a.txt");
    const turns = t.backend["turns"] as unknown as { capture(id: string): Promise<unknown> };
    const capture = vi.spyOn(turns, "capture").mockRejectedValueOnce(new Error("Git failed."));
    await t.rollBack(id, t.points(id)[0].seq);
    expect(capture).toHaveBeenCalled();
    expect(t.backend.turnChanges(id)[0]).toMatchObject({ since: "rollback", problem: expect.any(String) });
    commit(cwd, "mine.txt", "since\n");
    await t.undo(id);
    expect([read(cwd, "a.txt"), read(cwd, "mine.txt")]).toEqual(["two\n", null]);
    expect(sh(cwd, "diff", "--cached", "--name-only")).toBe("");
  });

  it.each(["partway", "before recording", "while recording"] as const)("can be undone if Nimis closed %s, files and conversation both", async (when) => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    const { sessionId } = t.thread(id)!;
    const turns = t.backend["turns"];
    const [point] = t.points(id);
    if (when === "partway") {
      // Killed with a file written: nothing after that happens.
      vi.spyOn(t.store, "rollBack").mockImplementationOnce(() => {
        throw new Error("Killed.");
      });
      vi.spyOn(turns, "release").mockResolvedValue();
      vi.spyOn(t.backend as unknown as { drainQueue(): void }, "drainQueue").mockReturnValue();
      t.forkSession.mockImplementationOnce(() => {
        t.backend.sendMessage(id, "sent meanwhile");
        return forkFakeSession();
      });
      await expect(t.rollBack(id, point.seq)).rejects.toThrow("Killed.");
      write("a.txt", "one\n")(t.cwd(id));
      // The user goes on working while it's closed.
      write("mine.txt", "mine\n")(t.cwd(id));
    } else {
      if (when === "before recording") vi.spyOn(turns, "rolledBack").mockResolvedValue();
      // Its row is saved, but what `hold` kept is still there.
      else vi.spyOn(turns as unknown as { remove(): Promise<void> }, "remove").mockResolvedValue();
      await t.rollBack(id, point.seq);
      expect(t.thread(id)?.sessionId).not.toBe(sessionId);
    }
    expect(t.store.brokenRollbacks()).toEqual([id]);
    await t.backend.shutdown();

    const u = await setup({ dir: t.dir });
    await u.backend.turnsRecorded();
    expect(u.store.brokenRollbacks()).toEqual([]);
    expect(u.rolledBack(id)).toHaveLength(1);
    expect(u.rolledBack(id)[0].cutShort ?? "").toMatch(when === "partway" ? /Nimis closed while/ : /^$/);
    if (when === "partway") {
      u.backend.sendMessage(id, "sent after");
      expect([u.queued(id), u.sent]).toEqual([["sent meanwhile", "sent after"], []]);
      expect(u.backend.getQueue(id).paused).toMatch(/Undo it first/);
    }
    expect(await u.preview(id, u.rolledBack(id)[0].seq)).toMatchObject({ between: when === "partway" ? ["mine.txt"] : [] });
    await u.undo(id);
    expect(read(u.cwd(id), "a.txt")).toBe("two\n");
    expect(u.thread(id)?.sessionId).toBe(sessionId);
  });

  it("still knows whose edits those made while Nimis was closed are, once the thread went on", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    vi.spyOn(t.backend["turns"], "rolledBack").mockResolvedValue();
    await t.rollBack(id, t.points(id)[0].seq);
    write("mine.txt", "mine\n")(t.cwd(id));
    await t.backend.shutdown();
    const u = await setup({ dir: t.dir });
    await u.backend.turnsRecorded();
    await u.turn(id, write("a.txt", "three\n"));
    expect(await u.preview(id, u.points(id)[0].seq)).toMatchObject({ files: [{ path: "a.txt" }, { path: "mine.txt" }], between: ["mine.txt"] });
  });

  it("can still be undone after git has cleaned up", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    const cwd = t.cwd(id);
    await t.turn(id, write("a.txt", "two\n"));
    write("staged.txt", "staged\n")(cwd);
    sh(cwd, "add", "staged.txt");
    write("staged.txt", "and edited\n")(cwd);
    await t.rollBack(id, t.points(id)[0].seq);
    sh(cwd, "reflog", "expire", "--expire=now", "--all");
    sh(cwd, "gc", "-q", "--prune=now");
    await t.undo(id);
    expect([read(cwd, "a.txt"), read(cwd, "staged.txt"), sh(cwd, "show", ":staged.txt")]).toEqual(["two\n", "and edited\n", "staged"]);
  });

  it("removes what it kept when the thread is deleted", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    await t.turn(id, write("a.txt", "two\n"));
    await t.rollBack(id, t.points(id)[0].seq);
    const cwd = t.cwd(id);
    expect(t.refs(id)).toHaveLength(3);
    await t.backend.deleteThread(id, false);
    await t.backend.turnsRecorded();
    expect(sh(cwd, "for-each-ref", "refs/nimis")).toBe("");
    expect(read(cwd, "a.txt")).toBe("one\n");
  });

  it("only takes in a thread in a folder of the checkout, not one around it", async () => {
    const t = await setup();
    const id = await t.start(write("a.txt", "one\n"));
    mkdirSync(join(t.cwd(id), "packages"));
    await t.turn(id, write("a.txt", "two\n"));
    const [point] = t.points(id);
    const free = t.backend.rollbacks["checkFree"].bind(t.backend.rollbacks);
    const target = t.backend.rollbacks["target"](id, point.seq);
    const other = { ...t.thread(id)!, id: "other", title: "Inner", cwd: join(t.cwd(id), "packages") };
    vi.spyOn(t.store, "listThreads").mockReturnValue([other]);
    vi.spyOn(t.store, "workedAfter").mockReturnValue(true);
    vi.spyOn(t.backend["rollbacks"]["host"], "working").mockReturnValue(false);
    expect(() => free(target, t.cwd(id))).toThrow(/“Inner” has worked/);
    // Nor one in a worktree of its own, wherever that is.
    vi.spyOn(t.store, "listThreads").mockReturnValue([{ ...other, worktreePath: other.cwd }]);
    expect(() => free(target, t.cwd(id))).not.toThrow();
    vi.spyOn(t.store, "listThreads").mockReturnValue([{ ...other, cwd: join(t.cwd(id), "..") }]);
    expect(() => free(target, t.cwd(id))).not.toThrow();
  });
});
