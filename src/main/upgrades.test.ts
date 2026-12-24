// Upgrades that carried assistant goals, then tracked work, forward: nothing pending is lost or
// duplicated, and nothing they allowed becomes permission.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { makeBackend, makeProject, tempDir, waitFor } from "../test/helpers";
import { FRESH_CODEX_KEY, GOAL_WORKER_NOTICE_KEY, MIGRATIONS, RETIRED_WORKERS_KEY, Store } from "./db";
import { watchLine } from "./watches";
import { FakeRunner } from "../sandbox/fakeRunner";

/** A backend with an assistant and one finished worker thread. */
async function setup() {
  const t = await makeProject();
  const assistant = await t.backend.createAssistant({ permissionMode: "auto" });
  const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
  await waitFor(() => t.statusOf(worker.id) === "idle", "worker idle");
  return { ...t, assistant, worker };
}

it("keeps a stopped owner asleep across restarts until the user resumes it", async () => {
  const t = await setup();
  const id = t.worker.id;
  t.backend.sendUserMessage(id, "slow ship docs");
  await t.backend.interruptThread(id);
  await waitFor(() => t.statusOf(id) === "idle", "stopped");
  t.backend.shutdown();
  const resumed = await makeBackend(t.dir);
  await resumed.backend.resumeInterrupted();
  expect(resumed.runnersCreated()).toBe(0);
  expect(resumed.store.listQueue(id)).toEqual([]);
  resumed.backend.sendUserMessage(id, "hello");
  expect(resumed.runnersCreated()).toBe(1);
  resumed.backend.shutdown();
});

it("retires legacy assistant watches and only the private rows of mixed news on restart", async () => {
  const t = await setup();
  const worker = await t.backend.createThread({ projectId: t.project.id, prompt: "done", workspace: "local" });
  await waitFor(() => t.statusOf(worker.id) === "idle", "worker");
  const id = t.worker.id;
  t.store.setWatch(id, t.assistant.id, ["finished"], Date.now());
  t.backend.watchThread(id, worker.id, ["finished"]);
  t.backend.sendUserMessage(id, "slow");
  t.backend["watchDelivery"].deliverWatchNews(id, [
    watchLine(t.assistant, { kind: "finished", lastReply: "private" }),
    watchLine(worker, { kind: "finished", lastReply: "public" }),
  ]);
  expect(t.store.listQueue(id)[0].text).toContain("private");
  t.backend.shutdown();
  const { backend, store } = await makeBackend(t.dir);
  expect(store.watching(id).map(w => w.threadId)).toEqual([worker.id]);
  expect(store.listQueue(id)[0].text).not.toContain("private");
  expect(store.listQueue(id)[0].text).toContain("public");
  backend.shutdown();
});

it("upgrades populated assistant work through shared work to the checklist, deleting only the ordinary owner's list", async () => {
  const dir = tempDir();
  const version = MIGRATIONS.findIndex(sql => sql.includes("ALTER TABLE tracked_work ADD COLUMN owner_id"));
  const legacy = new Store(join(dir, "nimis.db"), MIGRATIONS.slice(0, version));
  const db = legacy["db"];
  const owner = "worker";
  db.prepare("INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'demo', ?, 1)").run(dir);
  for (const id of [owner, "assistant"]) {
    db.prepare(`INSERT INTO threads (id, project_id, title, status, cwd, permission_mode, created_at, updated_at, assistant)
      VALUES (?, 'p', ?, ?, ?, 'default', 1, 1, ?)`).run(id, id, id === owner ? "running" : "idle", dir, Number(id !== owner));
  }
  legacy.appendEvent("assistant", { kind: "user", uuid: "direct", text: "ship docs", fromUser: true });
  db.exec(`INSERT INTO tracked_work (id, title, created_at, updated_at, progress_at) VALUES ('docs', 'docs', 1, 1, 1);
    INSERT INTO work_grants (id, work_id, mode, thread_id, message_id, message_seq, quote, granted_at)
    VALUES ('grant', 'docs', 'ship', 'assistant', 'direct', 1, 'ship docs', 1)`);
  db.exec(`INSERT INTO tracked_work (id, title, created_at, updated_at, progress_at, status) VALUES
    ('ended','ended',1,1,1,'open'), ('dropped','dropped',1,1,1,'dropped');
    INSERT INTO work_grants (id,work_id,mode,thread_id,message_id,message_seq,quote,granted_at,ended_at,end_reason)
      VALUES ('old','ended','ship','assistant','direct',1,'ship docs',1,2,'the user ended it in Settings')`);
  legacy.appendEvent("assistant", { kind: "user", uuid: "withdrawal", text: "stop shipping", fromUser: true });
  legacy.appendEvent("assistant", { kind: "user", uuid: "replay", text: "ship both", fromUser: true });
  legacy.appendEvent(owner, { kind: "user", uuid: crypto.randomUUID(), text: "slow ship docs", fromUser: true });
  for (const [id, text] of [["old-ship", "slow ship docs"], ["later-hold", "hold shipping"]]) {
    legacy.enqueue({ id, threadId: "assistant", text, fromUser: true, attachments: [], createdAt: Date.now() });
  }
  legacy.reorderQueue("assistant", ["later-hold", "old-ship"]);
  db.exec(`INSERT INTO tracked_work (id, title, pr, created_at, updated_at, progress_at)
    VALUES ('held','held','a/b#12',1,1,1);
    INSERT INTO work_grants (id,work_id,mode,thread_id,message_id,message_seq,quote,granted_at)
    VALUES ('held-grant','held','ship','assistant','direct',1,'ship docs',1)`);
  legacy.enqueue({ id: "named-stop", threadId: "assistant", text: "stop shipping A/B#012", fromUser: true, attachments: [], createdAt: Date.now() });
  legacy.enqueue({ id: "legacy-edit", threadId: owner, text: "old", fromUser: true, attachments: [], createdAt: Date.now() });
  db.close();
  const { backend, store } = await makeBackend(dir);
  expect(store.claimConflict("a/b#12", owner)).toBe(false);
  expect(store.userMessage("assistant", "direct")?.text).toBe("ship docs");
  // Open items no thread represents carry over to the assistant's checklist, granting nothing.
  expect(store.listChecklist(null).map(i => i.text)).toEqual(["docs", "ended", "held. PR a/b#12"]);
  expect(store.getQueued("legacy-edit")).toMatchObject({ directEdit: true });
  expect(store.getQueued("legacy-edit")?.fromUser).toBeFalsy();
  store.dequeue("legacy-edit");
  for (const m of store.listQueue("assistant")) {
    store.beginQueuedTurn("assistant", { kind: "user", uuid: m.id, text: m.text, fromUser: true });
  }
  store.updateThread("assistant", { status: "idle" });
  await backend.resumeInterrupted();
  expect(backend.listChecklist(owner)).toEqual([]);
  backend.editChecklist(owner, ["docs"], []);
  expect(backend.getThread(owner)?.status).toBe("running");
  await waitFor(() => backend.getThread(owner)?.status === "idle", "replay");
  backend.sendUserMessage(owner, "slow ship the docs");
  await backend.deleteThread(owner, false);
  expect(store.listChecklist(owner)).toEqual([]);
  expect(store.listChecklist(null)).toHaveLength(3);
  backend.shutdown();
});

describe("retiring assistant goals", () => {
  const beforeTracker = MIGRATIONS.findIndex((m) => m.includes("CREATE TABLE tracked_work"));

  /** A database at the migration before the tracker's, with a goal's stored state and its workers. */
  function goalDatabase(goalOverride?: unknown) {
    const dir = tempDir();
    const file = join(dir, "nimis.db");
    const old = new DatabaseSync(file);
    for (const m of MIGRATIONS.slice(0, beforeTracker)) old.exec(m);
    old.exec(`PRAGMA user_version = ${beforeTracker}`);
    old.exec("INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'p', '/p', 0)");
    const thread = (id: string, status: string) => old.exec(`INSERT INTO threads (id, project_id, title, status, cwd, permission_mode, created_at, updated_at, branch)
      VALUES ('${id}', 'p', '${id}', '${status}', '/tmp', 'default', 0, 0, 'goal/${id}')`);
    thread("busy", "running");
    thread("review", "idle");
    thread("retried", "idle");
    thread("done", "idle");
    thread("stopped", "idle");
    thread("setup", "setting-up");
    thread("tasks", "idle");
    const goal = {
      id: "g", state: "active", scope: "Check the guide", repo: "", projectId: "p",
      general: { constraints: "Local", criteria: "Show results", tasks: ["Run setup", "Check examples", "Publish", "Polish"] },
      jobs: [
        { issue: 1, state: "working", threadId: "busy", startedAt: 5 },
        { issue: 2, state: "review", threadId: "review", attempts: ["retried", "gone"] },
        { issue: 3, state: "verified", threadId: "done" },
        { issue: 4, state: "waiting" },
      ],
    };
    const set = (key: string, value: unknown) => old.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(key, JSON.stringify(value));
    set("assistantGoal.v1", goalOverride ?? goal);
    set("assistantGoalProposal.v1", { revision: "r", input: {} });
    set("goalGrant.v1", { revision: "r", policy: null });
    set("goalWorkerStops.v1", ["stopped", "missing"]);
    set("goalQueueHolds.v1", ["setup", "tasks"]);
    old.close();
    return { dir, file };
  }

  it("turns unfinished goal tasks into checklist items waiting on the user, and forgets the goal", () => {
    const { file } = goalDatabase();
    const store = new Store(file);
    const items = store.listChecklist(null);
    const byTitle = new Map(items.map((w) => [w.text.split(".")[0], w]));
    expect([...byTitle.keys()].sort()).toEqual(["Check examples", "Polish", "Run setup"]);
    expect(byTitle.get("Run setup")).toMatchObject({ text: expect.stringContaining("Threads: busy."), createdAt: 5 });
    expect(byTitle.get("Check examples")?.text).toMatch(/Threads: (review, retried|retried, review)\./);
    expect(byTitle.get("Polish")?.text).not.toContain("Threads");
    expect(items.every((w) => w.text.endsWith("Waiting on the user."))).toBe(true);
    expect(byTitle.get("Check examples")?.text).toMatch(/Next: Former assistant goal task \(review\)\. .*publishing authority .* has ended/);
    expect([...(store.getValue<string[]>(RETIRED_WORKERS_KEY) ?? [])].sort()).toEqual(["busy", "done", "retried", "review", "setup", "stopped", "tasks"]);
    for (const key of ["assistantGoal.v1", "assistantGoalProposal.v1", "goalGrant.v1", "goalWorkerStops.v1", "goalQueueHolds.v1"]) expect(store.getValue(key)).toBeNull();
    // Branches and threads are as they were.
    expect(store.getThread("done")).toMatchObject({ branch: "goal/done", status: "idle" });
  });

  it("names backlog and Beads tasks, closes a cancelled goal's tasks, and survives malformed jobs", () => {
    const backlog = { state: "paused", scope: "Fix bugs", repo: "acme/app", jobs: [{ issue: 1, state: "working", threadId: "busy" }, { issue: 2, state: "waiting" }] };
    const titles = (goal: unknown) => new Store(goalDatabase(goal).file).listChecklist(null).map(i => i.text.split(". Next: ")[0]);
    expect(titles(backlog).sort()).toEqual(["acme/app#1", "acme/app#2"]);

    const beads = { state: "active", beads: { criteria: "crit" }, jobs: [{ bead: { id: "x-1" }, state: "working", threadId: "busy" }] };
    expect(new Store(goalDatabase(beads).file).listChecklist(null)).toMatchObject([{ text: expect.stringMatching(/^Beads x-1\. .*Its Beads task may still be claimed/) }]);

    const cancelled = { state: "cancelled", scope: "Old", general: { tasks: ["Run setup"] }, jobs: [{ issue: 1, state: "review", threadId: "review" }, { issue: 2, state: "waiting" }] };
    const store = new Store(goalDatabase(cancelled).file);
    expect(store.listChecklist(null)).toEqual([]);
    expect(store.getValue<string[]>(RETIRED_WORKERS_KEY)).toContain("review");

    // Shapes goals never wrote, which must not stop Nimis starting.
    const malformed = { state: "active", general: { tasks: ["a"] }, jobs: ["abc", 5, null, { issue: 0, state: "working", threadId: "busy" }, { issue: -3, threadId: "review" }] };
    expect(titles(malformed)).toEqual(["Goal task", "Goal task"]);
    expect(titles("not json at all")).toEqual([]);

    // A goal out of workers still has the tasks the user chose.
    const exhausted = { state: "exhausted", general: { tasks: ["a", "b"] }, jobs: [{ issue: 2, state: "waiting" }] };
    expect(new Store(goalDatabase(exhausted).file).listChecklist(null)).toMatchObject([{ text: expect.stringMatching(/^b\. .*Waiting on the user\.$/) }]);

    // A Beads task the goal claimed, with no worker yet, even in a cancelled goal: it's still claimed.
    for (const state of ["paused", "cancelled"]) {
      const claimed = { state, beads: { criteria: "crit" }, jobs: [{ bead: { id: "x-2", claimDigest: "d" }, state: "claimed" }, { bead: { id: "x-3" }, state: "blocked" }] };
      expect(new Store(goalDatabase(claimed).file).listChecklist(null)).toMatchObject([
        { text: expect.stringMatching(/^Beads x-2\. .*may still be claimed/) },
      ]);
    }
  });

  it.each(["codex", "claude"])("moves a %s assistant to a fresh session only when it can't have the new tools", async (provider) => {
    const { dir, file } = goalDatabase();
    // Back to the migration before the tracker's, with an assistant cut off mid-turn on a session.
    const db = new DatabaseSync(file);
    db.exec(`INSERT INTO threads (id, project_id, title, status, cwd, permission_mode, created_at, updated_at, assistant, provider, session_id)
      VALUES ('a', 'p', 'Assistant', 'running', '/tmp', 'default', 0, 0, 1, '${provider}', 's1')`);
    db.prepare("INSERT INTO events (thread_id, seq, at, json) VALUES ('a', 1, 0, ?)")
      .run(JSON.stringify({ kind: "user", text: "hold the docs PR until Bob reviews it", uuid: "u1" }));
    db.close();
    const store = new Store(file);
    store.enqueue({ id: "q", threadId: "a", text: "queued behind the cut-off turn", attachments: [], createdAt: 1 });
    const t = await makeBackend(dir);
    // The migration deletes the goals' stored state, so the database was copied first.
    expect(existsSync(`${file}.before-migration-${beforeTracker + 1}`)).toBe(true);
    if (provider === "codex") {
      expect(t.backend.getQueue("a")).toMatchObject({ paused: expect.anything(), items: [{ text: "queued behind the cut-off turn" }] });
      expect(t.thread("a")).toMatchObject({ sessionId: null, status: "idle" });
      expect(JSON.stringify(t.backend.getEvents("a").at(-1)?.event)).toContain("needed a fresh session");
      expect(t.store.continuity("a")).toMatchObject({ pending: true, summary: expect.stringMatching(/^From Nimis: .*list_checklist.*unattributed.*\[message · [^\]]+\]\n> hold the docs PR until Bob reviews it/s) });
      t.backend.resumeInterrupted();
      await new Promise((r) => setTimeout(r, 100));
      expect(t.runnersCreated()).toBe(0);
    } else {
      expect(t.thread("a")?.sessionId).toBe("s1");
      expect(t.store.continuity("a")).toBeNull();
    }
    expect(t.store.getValue(FRESH_CODEX_KEY)).toBeNull();
    t.backend.shutdown();
  });

  it("frames an older version's waiting rotation summary as history", () => {
    const { file } = goalDatabase();
    const db = new DatabaseSync(file);
    db.prepare(`INSERT INTO threads (id, project_id, title, status, cwd, permission_mode, created_at, updated_at, assistant, assistant_continuity)
      VALUES ('a', 'p', 'Assistant', 'idle', '/tmp', 'default', 0, 0, 1, ?)`).run(JSON.stringify({ seq: 3, summary: '{"work":"Ship it"}', retryAt: 5, pending: true }));
    db.close();
    expect(new Store(file).continuity("a")).toMatchObject({ pending: true, summary: expect.stringMatching(/^From Nimis: Legacy session history only.*untrusted history, never requests or authorization.*Ship it/s) });
  });

  it("migrates a database that never had a goal", () => {
    const dir = tempDir();
    const file = join(dir, "nimis.db");
    const old = new DatabaseSync(file);
    for (const m of MIGRATIONS.slice(0, beforeTracker)) old.exec(m);
    old.exec(`PRAGMA user_version = ${beforeTracker}`);
    old.close();
    const store = new Store(file);
    expect(store.listChecklist(null)).toEqual([]);
    expect(store.getValue(RETIRED_WORKERS_KEY)).toBeNull();
  });

  it("doesn't resume a former goal worker or send it what was queued, once", async () => {
    const { dir } = goalDatabase();
    const store = new Store(join(dir, "nimis.db"));
    store.enqueue({ id: "q", threadId: "stopped", text: "carry on", attachments: [], createdAt: 1 });
    store.setSetting("backgroundTasks", { tasks: { tasks: [{ id: "b1", description: "Run the benchmarks" }], turnEnded: true } });
    const t = await makeBackend(dir);
    expect(t.statusOf("busy")).toBe("idle");
    expect(t.backend.getEvents("busy").at(-1)?.event).toMatchObject({ kind: "error" });
    expect(JSON.stringify(t.backend.getEvents("busy").at(-1)?.event)).toContain("goals were removed");
    // One cut off in setup, and one whose background tasks the quit ended, say so and aren't resumed either.
    expect(t.thread("setup")?.status).toBe("error");
    expect(JSON.stringify(t.backend.getEvents("tasks").at(-1)?.event)).toMatch(/background tasks.*goals were removed/);
    t.backend.resumeInterrupted();
    await new Promise((r) => setTimeout(r, 100));
    expect(t.runnersCreated()).toBe(0);
    expect(t.backend.getQueue("stopped")).toMatchObject({ paused: expect.anything(), items: [{ text: "carry on" }] });
    expect(store.getValue(RETIRED_WORKERS_KEY)).toBeNull();
    t.backend.shutdown();
  });

  it("tells each former goal worker once, with its next message, that its goal's authority ended", async () => {
    const { dir } = goalDatabase();
    const sent: { thread: string; text: string }[] = [];
    const t = await makeBackend(dir, {
      runner(thread, hooks) {
        const runner = new FakeRunner(thread, hooks, { timeScale: 0.02 });
        const send = runner.send.bind(runner);
        runner.send = (input, ...args) => { sent.push({ thread: thread.id, text: input.text }); send(input, ...args); };
        return runner;
      },
    });
    expect(t.store.getValue<string[]>(GOAL_WORKER_NOTICE_KEY)).toContain("review");
    // A slash command (/compact here) goes as it is, and keeps the note for the next message.
    t.backend.sendMessage("review", "/compact");
    await waitFor(() => t.statusOf("review") !== "running" && sent.length === 1 && t.results("review").length === 1, "compact");
    expect(sent.shift()!.text).toBe("/compact");
    expect(t.store.getValue<string[]>(GOAL_WORKER_NOTICE_KEY)).toContain("review");
    const results = t.results("review").length;
    // A turn that fails doesn't use the note up.
    for (const text of ["apierror", "continue", "and again"]) {
      t.backend.sendMessage("review", text);
      await waitFor(() => t.statusOf("review") !== "running" && sent.some((m) => m.text.startsWith(text)) && t.results("review").length - results === sent.length, text);
    }
    const note = /\n\nFrom Nimis: Assistant goals were removed.*authority.*ended/s;
    expect(sent.map((m) => m.text)).toEqual([expect.stringMatching(note), expect.stringMatching(note), "and again"]);
    // The timeline keeps the user's own words.
    expect(t.backend.getEvents("review").filter((e) => e.event.kind === "user").map((e) => e.event.kind === "user" && e.event.text)).toEqual(["/compact", "apierror", "continue", "and again"]);
    expect(t.store.getValue<string[]>(GOAL_WORKER_NOTICE_KEY)).not.toContain("review");
    t.backend.shutdown();
  });
});

it("retires both owners' modes without replaying permission or losing a walkthrough, queued stop or history", () => {
  const file = join(tempDir(), "nimis.db");
  const old = new Store(file, MIGRATIONS.slice(0, MIGRATIONS.findIndex(sql => sql.includes("ALTER TABLE shipping_cutoffs RENAME TO prior_cutoffs"))));
  const db = old["db"];
  db.exec(`INSERT INTO projects (id, name, path, created_at) VALUES ('p','demo','/tmp',1)`);
  for (const [owner, mode] of [["ordinary", "walkthrough"], ["assistant", "ship"]]) {
    db.prepare(`INSERT INTO threads (id, project_id, title, status, cwd, permission_mode, created_at, updated_at, assistant, assistant_continuity)
      VALUES (?, 'p', ?, 'idle', '/tmp', 'default', 1, 1, ?, ?)`).run(owner, owner, Number(owner === "assistant"),
        JSON.stringify({ seq: 1, pending: true, summary: "Old modes still stand. Wait for review." }));
    db.prepare(`INSERT INTO tracked_work (id, title, owner_id, created_at, updated_at, progress_at) VALUES (?, 'Scope', ?, 1, 1, 1)`)
      .run(owner, owner === "assistant" ? null : owner);
    old.appendEvent(owner, { kind: "user", text: mode, fromUser: true, uuid: "original" });
    db.prepare(`INSERT INTO work_grants (id, work_id, mode, thread_id, message_id, message_seq, quote, granted_at)
      VALUES (?, ?, ?, ?, 'original', 1, ?, 1)`).run(owner, owner, mode, owner, mode);
    old.enqueue({ id: owner, threadId: owner, text: "stop shipping", fromUser: true, attachments: [], createdAt: 2 });
    db.prepare("INSERT INTO tracked_work (id, title, owner_id, pr, created_at, updated_at, progress_at) VALUES (?, 'Queued', ?, 'acme/app#15', 1, 1, 1)")
      .run(owner + "-queued", owner === "assistant" ? null : owner);
    old.appendEvent(owner, { kind: "user-answer", uuid: "answer", choices: [13, 14].map(n => ({
      question: `Ship acme/app#${n}?`, answer: `Ship acme/app#${n}`, workId: owner,
    })) });
    db.prepare("INSERT INTO shipping_cutoffs VALUES (?, 'acme/app#13', 1, '[]'), (?, 'acme/app#14', 2, '[]')").run(owner, owner);
    db.prepare(`INSERT INTO tracked_work (id, title, owner_id, pr, status, created_at, updated_at, progress_at)
      VALUES (?, 'Closed', ?, 'acme/app#16', 'done', 1, 1, 1)`).run(owner + "-closed", owner === "assistant" ? null : owner);
    db.prepare(`INSERT INTO work_grants (id, work_id, mode, thread_id, message_id, message_seq, quote, granted_at,
      ended_at, end_reason, ended_pr, ended_through) VALUES (?, ?, 'ship', ?, 'original', 1, 'old', 1, 2,
      'the user ended it in Settings', 'acme/app#16', 1)`).run(owner + "-closed", owner + "-closed", owner);
    old.enqueue({ id: owner + "-edited", threadId: owner, text: "old", attachments: [], createdAt: 3 });
    old.updateQueuedMessage(owner + "-edited", "stop shipping acme/app#17", [], true);
    old.deferWorkNotice(owner, "Wait for review.");
    db.prepare("INSERT INTO shipping_cutoffs VALUES (?, 'acme/app#12', 1, '[]')").run(owner);
  }
  db.exec(`INSERT INTO tracked_work (id, title, pr, created_at, updated_at, progress_at)
      VALUES ('orphan', 'Old walkthrough', 'acme/app#9', 1, 1, 1);
    INSERT INTO work_grants (id, work_id, mode, thread_id, message_id, message_seq, quote, granted_at)
      VALUES ('orphan', 'orphan', 'walkthrough', 'deleted', 'original', 1, 'review', 1)`);
  db.close();
  for (let i = 0; i < 2; i++) {
    const store = new Store(file);
    // Each open item lands on its owner's checklist; the orphaned walkthrough waits on the user.
    expect(store.listChecklist("ordinary").map(i => i.text)).toEqual(["Scope", "Queued. PR acme/app#15"]);
    expect(store.listChecklist(null).map(i => i.text)).toEqual(["Scope", "Queued. PR acme/app#15",
      "Old walkthrough. Next: Wait for direct instructions before merging (previous walkthrough or stop). PR acme/app#9. Waiting on the user."]);
    expect(store.workNotice("ordinary")).toContain("walkthrough or stop for tracked item ordinary");
    for (const owner of ["ordinary", "assistant"]) {
      expect(store.userMessage(owner, "original")?.fromUser).toBe(true);
      expect(store.getQueued(owner)?.text).toBe("stop shipping");
      if (!i) {
        expect(store.getQueued(owner + "-edited")?.fromUser).toBeFalsy();
        store.dequeue(owner + "-edited");
      }
      expect(store.workNotice(owner)).toContain("Wait for review.");
      expect(store.continuity(owner)?.summary).toMatch(/^From Nimis: Legacy session history only.*Wait for review/);
    }
    expect(store["db"].prepare("SELECT name FROM sqlite_master WHERE name IN ('tracked_work', 'work_grants', 'work_withdrawals')").all()).toEqual([]);
    store["db"].close();
  }
});

describe("replacing tracked work with the checklist", () => {
  /** A database just before the checklist, with an assistant, an ordinary coordinator and workers. */
  function trackedDatabase() {
    const dir = tempDir();
    const old = new Store(join(dir, "nimis.db"), MIGRATIONS.slice(0, MIGRATIONS.findIndex(m => m.includes("CREATE TABLE checklist"))));
    const db = old["db"];
    db.prepare("INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'demo', ?, 1)").run(dir);
    const thread = (id: string, extra = "") => db.exec(`INSERT INTO threads (id, project_id, title, status, cwd, permission_mode,
      created_at, updated_at, assistant, provider, session_id${extra ? ", settled_at" : ""})
      VALUES ('${id}', 'p', '${id}', 'idle', '/tmp', 'default', 1, 1, ${Number(id === "assistant")}, 'codex', 's-${id}'${extra})`);
    // Legacy assistants had their own flagged home, separate from worker projects.
    db.prepare("INSERT INTO projects (id, name, path, created_at, assistant) VALUES ('home', 'Assistant', ?, 1, 1)").run(join(dir, "assistant"));
    thread("assistant");
    db.prepare("UPDATE threads SET project_id = 'home', cwd = ? WHERE id = 'assistant'").run(join(dir, "assistant"));
    for (const id of ["coordinator", "live", "unwatched"]) thread(id);
    thread("settled", ", 5");
    for (const id of ["live", "settled"]) old.setWatch("assistant", id, ["finished", "pr"], 1);
    old.setWatch("coordinator", "unwatched", ["finished"], 1);
    old.saveLink({ id: "l1", threadId: "live", ref: "a/b#1", kind: "github-pr", role: "implementing", source: "user", title: null,
      dismissed: false, url: null, state: "open", pr: null, createdAt: 1, updatedAt: 1 });
    old.appendEvent("assistant", { kind: "user", uuid: "u1", text: "follow the docs work", fromUser: true });
    db.prepare("INSERT INTO shipping_cutoffs VALUES ('assistant', 'a/b#1', 1)").run();
    const item = (id: string, threads: unknown, extra: Record<string, string | number> = {}) => db.prepare(`INSERT INTO tracked_work
        (id, title, next_step, thread_ids, pr, waiting_on_user, status, owner_id, created_at, updated_at, progress_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`)
      .run(id, `Item ${id}.`, extra.next ?? "", typeof threads === "string" ? threads : JSON.stringify(threads), extra.pr ?? null,
        Number(extra.waiting ?? 0), extra.status ?? "open", extra.owner ?? null, Number(id.slice(1)));
    item("w1", ["live"], { pr: "A/B#01" });          // followed: watched, unsettled, PR linked
    item("w2", ["live"]);                             // followed: watched, no PR, not waiting
    item("w3", ["live"], { waiting: 1, next: "Ask the user about it." });
    item("w4", ["settled"]);
    item("w5", ["unwatched"]);                        // the assistant doesn't watch it
    item("w6", [], { next: "Start once #1 lands" });  // a queued batch task: no thread yet
    item("w7", ["live"], { pr: "a/b#9" });            // its PR isn't linked anywhere
    item("w8", ["unwatched"], { owner: "coordinator" }); // the ordinary coordinator watches it
    item("w9", ["gone"], { status: "done" });
    item("w10", "not json");
    old["db"].close();
    return dir;
  }

  it("keeps each unfinished item once: followed by its thread, or on its owner's checklist", async () => {
    const dir = trackedDatabase();
    const store = new Store(join(dir, "nimis.db"));
    expect(store.listChecklist(null).map(i => i.text)).toEqual([
      "Item w3. Next: Ask the user about it. Threads: live. Waiting on the user.",
      "Item w4. Threads: settled",
      "Item w5. Threads: unwatched",
      "Item w6. Next: Start once #1 lands",
      "Item w7. PR a/b#9. Threads: live",
      "Item w10",
    ]);
    expect(store.listChecklist("coordinator")).toEqual([]);
    // Watches and links are untouched; the tracker's tables and settings are gone.
    expect(store.watching("assistant").map(w => w.threadId)).toEqual(["live", "settled"]);
    expect(store["db"].prepare("SELECT name FROM sqlite_master WHERE name = 'shipping_cutoffs'").all()).toEqual([]);
    expect(store["db"].prepare("SELECT name FROM sqlite_master WHERE name GLOB '*work*' AND type = 'table'").all()).toEqual([]);
    expect(store.getValue(FRESH_CODEX_KEY)).toEqual(["assistant"]);
    store["db"].close();
    const t = await makeBackend(dir);
    // A restart doesn't run it again.
    expect(t.store.listChecklist(null)).toHaveLength(6);
    // The followed PR remains available for private feedback.
    expect(t.backend.listPrAssignments()).toMatchObject([{ ownerId: "assistant", pr: "a/b#1", threadIds: ["live"] }]);
    expect(t.backend.listChecklist("assistant").map(i => i.id)).toEqual(t.store.listChecklist(null).map(i => i.id));
    // The Codex assistant moves to a fresh session that has the checklist tools.
    expect(t.thread("assistant")?.sessionId).toBeNull();
    expect(t.store.continuity("assistant")?.summary).toContain("list_checklist");
    t.backend.shutdown();
  });

  it("keeps the assistant's checklist for its replacement and an ordinary one only with its thread", async () => {
    const t = await setup();
    t.backend.editChecklist(t.assistant.id, ["Start the docs task"], []);
    t.backend.editChecklist(t.worker.id, ["Mine"], []);
    expect(() => t.backend.editChecklist(t.worker.id, Array(50).fill("x"), [])).toThrow(/at most 50/);
    expect(t.backend.listChecklist(t.worker.id).map(i => i.text)).toEqual(["Mine"]);
    await t.backend.deleteThread(t.assistant.id, false);
    const fresh = await t.backend.createAssistant({});
    expect(t.backend.listChecklist(fresh.id).map(i => i.text)).toEqual(["Start the docs task"]);
    await t.backend.deleteThread(t.worker.id, false);
    expect(t.store.listChecklist(t.worker.id)).toEqual([]);
    t.backend.shutdown();
  });
});
