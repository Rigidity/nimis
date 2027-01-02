// Tools that support linked desktops treat them as one device (see pairedAgents.ts). Each probe here runs
// the same calls against a thread on the caller's own Mac and one on a paired desktop, and expects the same
// results, errors and effects. Private threads waiting for an answer (covered in
// desktops.test.ts) and threads hidden from other computers (in hiddenThreads.test.ts) are the exceptions.
// New tools can stay on this desktop instead, by declaring thisDesktopOnly (see CLAUDE.md, Linked desktops).
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { Desktops } from "./desktops";
import { createHandlers } from "./api";
import { FakeSpeech } from "../sandbox/fakeSpeech";
import type { Backend } from "./backend";
import type { RunnerHooks } from "./runner";
import { NIMIS_TOOL_NAMES, thisDesktopOnly, type NimisToolName } from "./mcp";
import { parseForm } from "@shared/elicitation";
import { ASSISTANT_MESSAGES_ONLY } from "./mcpInspection";
import { replyCursor } from "./replyPage";
import type { Store } from "./db";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { withhold, commit, makeClone, makeRepo, sh, waitFor, githubRemotes, liveHead } from "../test/helpers";
import { approve, setup } from "../test/pairedDesktops";
import { PAIRED_TURN_NEWS } from "@shared/desktop";
import { DEFAULT_WORKER_MODELS, type WorkerModels } from "@shared/workerModels";
import { feedSdk } from "../test/sdkEvents";

type Side = { name: "local" | "paired"; backend: Backend; store: Store; worker: string; idle: string; hooks: RunnerHooks; sync: () => Promise<void> };
type Call = (name: NimisToolName, args: Record<string, unknown>) => Promise<{ error: boolean; text: string }>;

async function pairedFixture(role: "ordinary" | "assistant", path: "server" | "direct") {
  const { a, b, x, sessions, remote, hold } = await setup();
  const lead = role === "assistant"
    ? await a.backend.createAssistant({ permissionMode: "auto" })
    : await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
  if (role === "assistant") a.backend.sendMessage(lead.id, "lead");
  await waitFor(() => sessions.has(lead.id), "lead active");
  const tools = sessions.get(lead.id)!.nimis;
  const call: Call = async (name, args) => {
    const tool = tools.server().tools.find((t) => t.name === name)!;
    const result = path === "direct" ? await tools.call(name, args) : await tool.run(z.object(tool.shape).parse(args));
    return { error: !!result.isError, text: (result.content[0] as { text: string }).text };
  };
  // Workers keep their first turn open, like the lead's, so only the probe changes their state.
  const local = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "hello" });
  hold.b = true;
  const paired = await b.backend.createThread({ projectId: b.project.id, workspace: "local", prompt: "hello" });
  await waitFor(() => sessions.has(local.id) && remote.has(paired.id), "workers active");
  // And threads whose turn is over.
  hold.a = hold.b = false;
  const [localIdle, pairedIdle] = await Promise.all([a, b].map((t) => t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "done" })));
  await waitFor(() => a.statusOf(localIdle.id) === "idle" && b.statusOf(pairedIdle.id) === "idle", "idle threads");
  hold.a = hold.b = true;
  // The paired desktop's directory is how the lead finds its threads.
  const sync = () => x.poll();
  await sync();
  const sides: Side[] = [
    { name: "local", backend: a.backend, store: a.store, worker: local.id, idle: localIdle.id, hooks: sessions.get(local.id)!, sync: async () => {} },
    { name: "paired", backend: b.backend, store: b.store, worker: paired.id, idle: pairedIdle.id, hooks: remote.get(paired.id)!, sync },
  ];
  return { hold, lead: lead.id, leadHooks: sessions.get(lead.id)!, a, b, call, sides };
}

for (const path of ["server", "direct"] as const)
  it.each(["ordinary", "assistant"] as const)(`${path}: a %s can check a paired worker's mark without copying or changing it`, async role => {
    const { call, b, sides } = await pairedFixture(role, path);
    const { idle, sync } = sides[1];
    const pr = "acme/app#12";
    b.github.put("acme/app", { kind: "github-pr", number: 12, title: "Work", state: "open",
      status: { head: "first", checks: "passing", failed: [], running: 0, review: null, unresolved: 0, conflicts: false, below: null } });
    await b.backend.addLink(idle, pr, "implementing");
    await b.backend.refreshLinks(idle);
    const item = await b.backend.notes.markReady(idle, { pr, changed: "Work", tested: "Tests", reviewedHead: liveHead(b.backend, idle, pr) });
    await sync();
    const listed = async (args: object = { scope: "all" }) => JSON.parse((await call("list_dashboard", { ...args })).text);
    expect(await listed()).toMatchObject({ items: [], linkedReady: [{ pr, threadId: idle, device: expect.any(String) }] });
    expect(await listed()).toMatchObject({linkedItems:[{kind:"ready",pr,threadId:idle,device:expect.any(String)}]});
    expect(await listed({})).not.toHaveProperty("linkedItems");
    expect(JSON.stringify(await listed())).not.toContain(item.id);
    expect(await listed({})).not.toHaveProperty("linkedReady");
    expect((await call("mark_ready", { pr, notReady: "Check" })).error).toBe(true);
    expect((await call("close_item", { itemId: item.id, as: "withdrawn", note: "Check" })).error).toBe(true);
    expect(b.store.dashboard.get(item.id)?.state).toBe("open");
    b.backend.setHideFromComputers(idle, true);
    await sync();
    expect(await listed()).not.toHaveProperty("linkedReady");
  });

/** Replaces ids that differ between the two sides with stable names. */
function normalize(value: unknown, ids: Map<string, string>) {
  let text = JSON.stringify(value);
  for (const [id, name] of ids) text = text.split(id).join(name);
  // Cursor proofs sign the thread's id, so they differ too, and the minute can turn between the sides.
  return JSON.parse(text.replace(/proof(\\*)":(\\*)"[\w-]+/g, 'proof$1":$2"<proof>')
    .replace(/"at(\\*)":(\\*)"[^"\\]*/g, '"at$1":$2"<at>').replace(/"createdAt(\\*)":\d+/g, '"createdAt$1":0'));
}

for (const path of ["server", "direct"] as const)
  it.each(["ordinary", "assistant"] as const)(`${path}: a %s lead answers approvals and questions on a paired thread as on a local one`, async (role) => {
    const { lead, a, call, sides } = await pairedFixture(role, path);
    const transcripts: unknown[] = [];
    for (const side of sides) {
      const { backend, store, worker, hooks, sync } = side;
      const ids = new Map([[worker, "<worker>"]]);
      const log: unknown[] = [];
      const record = async (name: NimisToolName, args: Record<string, unknown>) => {
        const result = await call(name, { threadId: worker, ...args });
        log.push([name, args, result]);
        return result;
      };
      const waiting = async () => {
        await sync();
        const read = await call("get_thread", { threadId: worker });
        expect(read.error, read.text).toBe(false);
        const items = JSON.parse(read.text).waitingFor;
        log.push(["waitingFor", items]);
        return items;
      };
      // The caller's watches of the worker, wherever it is.
      const watches = async () => {
        const self = JSON.parse((await call("current_thread", {})).text);
        const all = [...self.watching ?? [], ...self.watchingPaired ?? []] as { threadId: string; events: string[] }[];
        log.push(["watches", all.filter((w) => w.threadId === worker).map((w) => w.events)]);
      };
      const pending = () => backend.pendingApprovals().filter((r) => r.threadId === worker);
      const signal = new AbortController().signal;
      const raise = async (tool: string, input: Record<string, unknown>, userOnly?: boolean | "rule", safety: "check" | null = null) => {
        const before = pending().length;
        const outcome = hooks.requestApproval(tool, input, "toolu_" + ids.size, undefined, signal, undefined, safety, userOnly);
        await waitFor(() => pending().length > before, "raised");
        const id = pending().at(-1)!.id;
        ids.set(id, `<approval ${ids.size}>`);
        return { id, outcome };
      };

      // Only the user decides a proposal, which comes before the caller's own refusal.
      const before = pending().length;
      const proposing = hooks.nimis.call("propose_assistant_settings", { primaryId: null, change: { action: "create", name: "Suggested", preset: "coding", instructions: "Extra" } });
      await waitFor(() => pending().length > before, "proposal");
      const proposal = pending().at(-1)!.id;
      ids.set(proposal, "<proposal>");
      await waiting();
      expect(await record("answer_approval", { approvalId: proposal, allow: false })).toMatchObject({ error: true, text: expect.stringMatching(/Only the user can decide this proposal/) });
      expect(await record("answer_approval", { approvalId: proposal, allow: false, userRequested: true, message: "x".repeat(32001) }))
        .toMatchObject({ error: true, text: expect.stringMatching(/Only the user can decide this proposal/) });
      backend.cancelAssistantSettings(proposal);
      await proposing;

      const plain = await raise("Bash", { command: "ls" });
      const rule = await raise("Bash", { command: "git push" }, "rule");
      const sandbox = await raise("Bash", { command: "cat ~/.ssh/config" }, true);
      // Not watching: nothing can be answered, and answering agrees.
      for (const item of await waiting()) expect(item).toMatchObject({ canAllow: false, whyNot: expect.stringMatching(/needs-input/) });
      expect(await record("answer_approval", { approvalId: plain.id, allow: true })).toMatchObject({ error: true });
      expect(await record("answer_approval", { approvalId: "missing", allow: true })).toMatchObject({ error: true, text: expect.stringMatching(/no approval/) });
      expect(await record("answer_question", { approvalId: "missing", answers: { why: "x".repeat(32001) }, userRequested: true }))
        .toMatchObject({ error: true, text: expect.stringMatching(/no approval/) });
      if (side.name === "paired") {
        const transport = a.backend.desktops.transport;
        let checking = role === "ordinary";
        a.backend.desktops.transport = async (...args) => {
          if (!checking) throw Object.assign(new Error("Offline"), { code: "ECONNREFUSED" });
          checking = false;
          return transport(...args);
        };
        expect(await call("answer_approval", { threadId: worker, approvalId: plain.id, allow: true, userRequested: true }))
          .toEqual({ error: true, text: "Offline" });
        a.backend.desktops.transport = transport;
        expect(a.backend.desktops.pairedWatching(lead)).toEqual([]);
        expect(pending().some(r => r.id === plain.id)).toBe(true);
      }
      // A settled caller can't answer, even when the user asks.
      a.store.updateThread(lead, { settledAt: Date.now() });
      expect(await record("answer_approval", { approvalId: plain.id, allow: true, userRequested: true })).toMatchObject({ error: true, text: expect.stringMatching(/settled/) });
      await waiting();
      // A refused request sets up no watch.
      await watches();
      a.store.updateThread(lead, { settledAt: null });

      expect(await record("watch_thread", { events: ["needs-input"] })).toMatchObject({ error: false });
      expect((await waiting()).map((i: { canAllow: boolean }) => i.canAllow)).toEqual([true, false, false]);
      expect(await record("answer_approval", { approvalId: rule.id, allow: true })).toMatchObject({ error: true, text: expect.stringMatching(/Only the user/) });
      // The user's request reaches their own rules, never a sandbox change.
      expect(await record("answer_approval", { approvalId: sandbox.id, allow: true, userRequested: true })).toMatchObject({ error: true });
      expect(await record("answer_approval", { approvalId: rule.id, allow: true, userRequested: true })).toMatchObject({ error: false, text: "Allowed its Bash call." });
      // Already watching for needs-input: the watch stays as it was.
      await watches();
      expect(await record("answer_approval", { approvalId: sandbox.id, allow: false, message: "Not that file." })).toMatchObject({ error: false, text: "Denied its Bash call." });
      expect(await record("answer_approval", { approvalId: plain.id, allow: true })).toMatchObject({ error: false, text: "Allowed its Bash call." });
      expect(await rule.outcome).toMatchObject({ allow: true });
      expect(await plain.outcome).toMatchObject({ allow: true });
      expect(await sandbox.outcome).toMatchObject({ allow: false, message: `Denied by the thread watching this one (${lead}): Not that file.` });
      expect(pending()).toEqual([]);
      expect(await record("unwatch_thread", {})).toMatchObject({ error: false, text: "No longer watching it." });

      // Questions, with the watch the user's request sets up staying for the next one.
      const question = { question: "Use blue?", header: "Color", multiSelect: false, options: [{ label: "Blue", description: "Ocean" }, { label: "Red", description: "Fire" }] };
      const answers = { [question.question]: "Blue" };
      const first = await raise("AskUserQuestion", { questions: [question] });
      // Watching for something else isn't enough; the user's request adds needs-input to that watch.
      expect((await call("watch_thread", { threadId: worker, events: ["finished"] })).error).toBe(false);
      // A refusal from the owner leaves that watch as it was.
      expect(await record("answer_approval", { approvalId: first.id, allow: true, userRequested: true })).toMatchObject({ error: true, text: expect.stringMatching(/answer_question/) });
      await watches();
      expect(await record("answer_question", { approvalId: first.id, answers })).toMatchObject({ error: true, text: expect.stringMatching(/Only a thread watching/) });
      await waiting();
      expect(await record("answer_question", { approvalId: first.id, answers, userRequested: true })).toMatchObject({ error: false, text: "Answered." });
      await watches();
      expect(await first.outcome).toMatchObject({ allow: true, input: { answers: { [question.question]: `Answer from watching thread ${lead}: Blue` } } });
      const second = await raise("AskUserQuestion", { questions: [question] });
      expect(await record("answer_approval", { approvalId: second.id, allow: true })).toMatchObject({ error: true, text: expect.stringMatching(/answer_question/) });
      expect(await record("answer_approval", { approvalId: second.id, allow: false })).toMatchObject({ error: false, text: "Dismissed its questions." });
      expect(await second.outcome).toMatchObject({ allow: false });

      // Safety checks on a bypass thread need a bypass watcher, wherever it is.
      store.updateThread(worker, { permissionMode: "bypassPermissions" });
      const check = await raise("Read", {}, false, "check");
      await waiting();
      expect(await record("answer_approval", { approvalId: check.id, allow: true, userRequested: true })).toMatchObject({ error: true, text: expect.stringMatching(/bypass/) });
      a.store.updateThread(lead, { permissionMode: "bypassPermissions" });
      await waiting();
      expect(await record("answer_approval", { approvalId: check.id, allow: true, userRequested: true })).toMatchObject({ error: false });
      expect(await check.outcome).toMatchObject({ allow: true });
      a.store.updateThread(lead, { permissionMode: "auto" });
      store.updateThread(worker, { permissionMode: "auto" });

      // Codex MCP forms show only to a watcher that can answer them.
      expect(await record("unwatch_thread", {})).toMatchObject({ error: false, text: "No longer watching it." });
      const form = hooks.elicit!(parseForm({ serverName: "demo", environmentId: "desktop-only", mode: "form", message: "Pick a count",
        requestedSchema: { type: "object", properties: { count: { type: "integer", minimum: 1 } }, required: ["count"] } })!, signal);
      await waitFor(() => !!backend.pendingFormIds()[worker], "form raised");
      expect(await waiting()).toBeUndefined();
      expect(await record("watch_thread", { events: ["needs-input"] })).toMatchObject({ error: false });
      const [{ approvalId: formId }] = await waiting();
      ids.set(formId, "<form>");
      expect(await record("answer_question", { approvalId: formId, answers: { count: "0" } })).toMatchObject({ error: true });
      expect(await record("answer_question", { approvalId: formId, answers: { count: "2" } })).toMatchObject({ error: false, text: "Answered." });
      expect(await form).toEqual({ action: "accept", values: { count: "2" } });
      expect(await record("unwatch_thread", {})).toMatchObject({ error: false, text: "No longer watching it." });
      transcripts.push(normalize(log, ids));
    }
    expect(transcripts[1]).toEqual(transcripts[0]);
  });

for (const path of ["server", "direct"] as const)
  it.each(["ordinary", "assistant"] as const)(`${path}: a %s lead reads a paired thread's history, queue, tasks and changes as a local one's`, async (role) => {
    const { lead, call, sides } = await pairedFixture(role, path);
    const transcripts: unknown[] = [];
    for (const { name: side, backend, store, worker, hooks, sync } of sides) {
      const ids = new Map([[worker, "<worker>"]]);
      const log: unknown[] = [];
      const record = async (name: NimisToolName, args: Record<string, unknown>, threadId = worker) => {
        await sync();
        const result = await call(name, { ...args, threadId });
        log.push([name, args, result]);
        return result.error ? result : JSON.parse(result.text);
      };

      const request = store.appendEvent(worker, { kind: "user", text: "Plant the beds. ".repeat(600) + "Then water them.", fromUser: true });
      store.appendEvent(worker, { kind: "user", text: "needle question", fromUser: true });
      const long = "word ".repeat(1500) + "needle ending";
      hooks.onEvent({ type: "record", event: { kind: "reply", blocks: [{ type: "text", text: long }] } });
      await waitFor(() => backend.recentMessageEvents(worker, 5).length >= 4, "reply recorded");
      const events = await record("get_events", { limit: 2 });
      await record("get_events", { beforeSeq: events.nextBeforeSeq, limit: 1 });
      const found = await record("search_thread", { query: "NEEDLE" });
      // Cursors from get_thread, get_events and search_thread all lead to the rest of the reply.
      // The rest of get_thread differs on purpose (see desktops.test.ts); its messages match.
      await sync();
      const recent = JSON.parse((await call("get_thread", { threadId: worker })).text);
      log.push(["recentMessages", recent.recentMessages]);
      const cursors = [recent.recentMessages.at(-1).read_message, events.items[0].read_message, found.items[0].read_message];
      for (const cursor of cursors) expect(cursor).toBeDefined();
      let page = await record("read_message", cursors[0]);
      while (page.read_message) page = await record("read_message", page.read_message);
      expect(page.text).toContain("needle ending");
      for (const cursor of cursors.slice(1)) await record("read_message", cursor);
      await record("read_message", { ...cursors[0], proof: "forged" });
      await record("read_message", { ...cursors[0], offset: cursors[0].offset + 1 });
      // Arguments a direct call checks itself; the server's client checks them before calling.
      if (path === "direct") for (const input of [{ limit: 0 }, { query: " " }]) await record("search_thread", { query: "needle", ...input });
      await record("search_thread", { query: "  needle ending " });
      // So is a long message from the user.
      const [asked] = (await record("get_events", { beforeSeq: request.seq + 1, limit: 1 })).items;
      let part = await record("read_message", asked.read_message);
      while (part.read_message) part = await record("read_message", part.read_message);
      expect(part.text).toMatch(/Then water them\.$/);

      store.enqueue({ threadId: worker, id: "first", text: "draft", createdAt: 1, attachments: [] });
      store.enqueue({ threadId: worker, id: "second", text: "draft", createdAt: 2, attachments: [] });
      const queue = await record("get_queue", { limit: 1 });
      expect(queue.items).toHaveLength(1);
      await record("get_queue", { offset: queue.nextOffset });
      await record("list_tasks", {});
      // A thread working in the project's own checkout shows no changes.
      await record("get_changes", {});

      const isolated = await backend.createThread({ projectId: store.listProjects()[0].id, workspace: "worktree", prompt: "edit" });
      ids.set(isolated.id, "<isolated>");
      await waitFor(() => !!backend.getThread(isolated.id)?.worktreePath, "worktree");
      const cwd = backend.getThread(isolated.id)!.worktreePath!;
      commit(cwd, "code.ts", "first\n");
      writeFileSync(join(cwd, "code.ts"), "second\n");
      sh(cwd, "add", ".");
      const changes = await record("get_changes", {}, isolated.id);
      // Commit times, and so ids, can differ between the two repositories.
      expect(changes.base).toBe(sh(cwd, "rev-parse", "HEAD~1"));
      ids.set(changes.base, "<base>");
      expect(changes.items).toHaveLength(2);
      for (const item of changes.items) expect((await record("get_diff", item, isolated.id)).hunks).toHaveLength(1);
      for (const target of ["../code.ts", ".env"]) await record("get_diff", { section: "staged", path: target }, isolated.id);

      // Missing threads read as unavailable, wherever they'd be. So does a linked desktop's assistant. One
      // here shows other threads its messages, but not its changes.
      const unavailable = { error: true, text: "Inspection unavailable. No thread with that ID can be inspected from here. Check list_threads." };
      const assistant = await backend.createAssistant(store.getAssistantThread() ? { profile: { name: "Second", instructions: "" } } : {});
      await sync();
      for (const name of ["get_events", "read_message", "get_diff"] as const) {
        const args = { ...cursors[0], section: "staged", path: "code.ts" };
        await record(name, args, "missing");
        if (side === "paired" || name === "get_diff")
          expect(await call(name, { ...args, threadId: assistant.id })).toEqual(side === "paired" ? unavailable : { error: true, text: ASSISTANT_MESSAGES_ONLY });
      }
      const said = store.appendEvent(assistant.id, { kind: "user", text: "garden plan. ".repeat(100), fromUser: true });
      await sync();
      const shown = await call("get_thread", { threadId: assistant.id });
      const read = await Promise.all([["get_events", {}], ["search_thread", { query: "garden" }], ["read_message", replyCursor(assistant.id, said.seq, 0)]]
        .map(([name, args]) => call(name as NimisToolName, { ...args as object, threadId: assistant.id })));
      if (side === "paired") {
        expect(JSON.parse(shown.text).recentMessages).toEqual([]);
        expect(read).toEqual([unavailable, unavailable, unavailable]);
      } else for (const result of [shown, ...read]) {
        expect(result.error, result.text).toBe(false);
        expect(result.text).toContain("garden plan.");
      }
      // Newer messages by position are only for threads here.
      const after = await call("get_events", { threadId: worker, afterSeq: 0 });
      if (side === "paired") expect(after).toMatchObject({ error: true, text: expect.stringMatching(/afterSeq works only with threads on this desktop/) });
      else expect(JSON.parse(after.text).items[0].text).toBe("hello");
      transcripts.push(normalize(log, ids));
    }
    expect(transcripts[1]).toEqual(transcripts[0]);
  });

for (const path of ["server", "direct"] as const)
  it.each(["ordinary", "assistant"] as const)(`${path}: a %s lead settles, snoozes and renames a paired thread as a local one`, async (role) => {
    const { lead, leadHooks, a, call, sides } = await pairedFixture(role, path);
    const until = Date.now() + 3_600_000;
    const transcripts: unknown[] = [];
    for (const { backend, store, worker, idle, sync } of sides) {
      const ids = new Map([[worker, "<worker>"], [idle, "<idle>"]]);
      const log: unknown[] = [];
      const record = async (name: NimisToolName, args: Record<string, unknown>) => {
        await sync();
        const result = await call(name, args);
        log.push([name, args, result]);
        return result;
      };
      const state = (id: string) => {
        const t = backend.getThread(id)!;
        log.push(["state", { title: t.title, titleSource: t.titleSource, settled: t.settledAt !== null, snoozedUntil: t.snoozedUntil, queuePaused: backend.getQueue(id).paused }]);
      };

      // Names.
      expect(await record("rename_thread", { threadId: idle, title: "  Release notes  " })).toEqual({ error: false, text: "Renamed." });
      state(idle);
      expect(await record("rename_thread", { threadId: idle, title: " " })).toEqual({ error: false, text: "Nimis will name it again." });
      state(idle);

      // Snoozing: the caller's checks, then the target's, then the timing.
      await record("snooze_thread", { threadId: idle, minutes: 5, until });
      await record("snooze_thread", { threadId: idle, until: 1 });
      expect((await record("snooze_thread", { threadId: idle, until })).error).toBe(false);
      await record("snooze_thread", { threadId: idle, until });
      state(idle);
      // An earlier wake time can resume held work sooner.
      await record("snooze_thread", { threadId: idle, until: until - 60_000 });
      await record("unsnooze_thread", { threadId: idle });
      await record("unsnooze_thread", { threadId: idle });
      state(idle);
      // Work continues while snoozed.
      expect((await record("snooze_thread", { threadId: worker, until })).error).toBe(false);
      await record("unsnooze_thread", { threadId: worker });
      store.updateThread(idle, { permissionMode: "bypassPermissions" });
      await record("snooze_thread", { threadId: idle, until });
      await record("snooze_thread", { threadId: idle, until, userRequested: true });
      await record("unsnooze_thread", { threadId: idle, userRequested: true });
      store.updateThread(idle, { permissionMode: "auto" });
      a.store.updateThread(lead, { permissionMode: "plan" });
      await record("snooze_thread", { threadId: idle, until });
      a.store.updateThread(lead, { permissionMode: "auto" });
      a.store.updateThread(lead, { snoozedUntil: until });
      await record("unsnooze_thread", { threadId: idle });
      a.store.updateThread(lead, { snoozedUntil: null });
      const asking = leadHooks.requestApproval("Bash", { command: "ls" }, "toolu_lead", undefined, new AbortController().signal);
      await waitFor(() => a.backend.pendingApprovals().some((r) => r.threadId === lead), "lead approval");
      await record("snooze_thread", { threadId: idle, until });
      a.backend.resolveApproval(a.backend.pendingApprovals().find((r) => r.threadId === lead)!.id, false);
      await asking;
      await record("snooze_thread", { threadId: "missing", until });

      // Settling: only finished work, unless the user asked, and never a running turn.
      await record("settle_thread", { threadId: worker });
      await record("settle_thread", { threadId: worker, userRequested: true });
      expect(await record("settle_thread", { threadId: idle })).toEqual({ error: false, text: "Settled." });
      expect(await record("unsettle_thread", { threadId: idle })).toEqual({ error: false, text: "Unsettled." });
      store.enqueue({ threadId: idle, id: "queued", text: "draft", createdAt: 1, attachments: [] });
      await record("settle_thread", { threadId: idle });
      await record("settle_thread", { threadId: idle, userRequested: true });
      state(idle);
      await record("settle_thread", { threadId: idle });
      await record("snooze_thread", { threadId: idle, until });
      // A settled caller can still settle, unsettle and rename, as locally.
      a.store.updateThread(lead, { settledAt: Date.now() });
      await record("unsettle_thread", { threadId: idle });
      await record("unsettle_thread", { threadId: idle });
      await record("rename_thread", { threadId: idle, title: "Shipped" });
      await record("snooze_thread", { threadId: idle, until });
      a.store.updateThread(lead, { settledAt: null });
      state(idle);
      transcripts.push(normalize(log, ids));
    }
    expect(transcripts[1]).toEqual(transcripts[0]);
  });

for (const path of ["server", "direct"] as const)
  it.each(["ordinary", "assistant"] as const)(`${path}: a %s lead changes and resumes a paired thread's queue as a local one's`, async (role) => {
    const { lead, a, call, sides } = await pairedFixture(role, path);
    const transcripts: unknown[] = [];
    for (const { backend, store, worker, sync } of sides) {
      const ids = new Map([[worker, "<worker>"]]);
      const log: unknown[] = [];
      // Queue revisions and message ids differ between the sides: name them in order.
      const remember = (value: unknown) => {
        if (typeof value === "string" && /^[0-9a-f-]{36}$/.test(value) && !ids.has(value)) ids.set(value, `<id ${ids.size}>`);
        else if (value && typeof value === "object") Object.values(value).forEach(remember);
      };
      const record = async (name: NimisToolName, args: Record<string, unknown>) => {
        await sync();
        const result = await call(name, { threadId: worker, ...args });
        const value = result.error || !result.text.startsWith("{") ? result.text : JSON.parse(result.text);
        remember(value);
        log.push([name, args, result]);
        return value;
      };
      const revision = async () => (await record("get_queue", {})).revision as string;

      // The lead's own messages, queued behind the running turn.
      const first = (await record("send_message", { text: "first" })).messageId;
      const second = (await record("send_message", { text: "second" })).messageId;
      const stale = await revision();
      await record("edit_queued", { messageId: first, revision: stale, text: "  first, edited  " });
      await record("edit_queued", { messageId: first, revision: stale, text: "again" });
      await record("move_queued", { messageId: first, neighborId: second, revision: await revision() });
      await record("remove_queued", { messageId: second, revision: await revision() });
      await record("remove_queued", { messageId: "missing", revision: await revision() });
      // The user's own message, only on request.
      store.enqueue({ threadId: worker, id: "users-message", text: "mine", createdAt: Date.now(), attachments: [] });
      await record("edit_queued", { messageId: "users-message", revision: await revision(), text: "theirs" });
      await record("edit_queued", { messageId: "users-message", revision: await revision(), text: "theirs", userRequested: true });
      await record("move_queued", { messageId: "users-message", neighborId: first, revision: await revision() });
      await record("move_queued", { messageId: "users-message", neighborId: first, revision: await revision(), userRequested: true });
      store.enqueue({ threadId: worker, id: "users-other", text: "other", createdAt: Date.now(), attachments: [] });
      await record("remove_queued", { messageId: "users-other", revision: await revision() });
      await record("remove_queued", { messageId: "users-other", revision: await revision(), userRequested: true });
      // The caller's checks, then the target's.
      a.store.updateThread(lead, { permissionMode: "plan" });
      await record("remove_queued", { messageId: first, revision: await revision() });
      a.store.updateThread(lead, { permissionMode: "auto" });
      store.updateThread(worker, { permissionMode: "bypassPermissions" });
      await record("remove_queued", { messageId: first, revision: await revision() });
      store.updateThread(worker, { permissionMode: "auto" });

      // Stop alone releases the next message exactly once, without granting queue control.
      expect(await record("interrupt_thread", { pauseQueue: false })).toBe("Requested a stop for the current turn. Waiting messages may start paid work immediately.");
      feedSdk(backend, worker, { type: "result", subtype: "error_during_execution", is_error: true });
      expect(backend.getQueue(worker)).toMatchObject({ paused: null, items: [{ id: first }] });
      expect(backend.getEvents(worker).filter(({ event }) => event.kind === "user" && event.uuid === "users-message")).toHaveLength(1);
      backend.sendUserMessage(worker, "another user message");

      // Resuming: only after the caller's own pause, unless asked.
      await record("resume_queue", { revision: await revision() });
      expect(await record("interrupt_thread", { pauseQueue: true })).toMatch(/^Requested a stop for the current turn\. The queue is paused/);
      // The held session ends its turn as a stopped one, as a real session does once interrupted.
      feedSdk(backend, worker, { type: "result", subtype: "error_during_execution", is_error: true });
      await waitFor(() => backend.getThread(worker)!.status === "idle", "stopped");
      expect((await record("get_queue", {})).pauseNotice).toContain("won't resume");
      // The user's message is in it.
      expect(await record("resume_queue", { revision: await revision() })).toMatchObject({ paused: false });
      await waitFor(() => backend.getQueue(worker).items.length < 2, "resumed");
      log.push(["queue", backend.getQueue(worker).items.map((m) => m.text)]);
      // Under the user's own Stop it can only withdraw what it sent.
      const third = (await record("send_message", { text: "third" })).messageId;
      await backend.interruptThread(worker, { pauseQueue: true });
      const waiting = await record("send_message", { text: "still waiting" });
      expect(waiting).toMatchObject({ status: "Queued", pauseNotice: expect.stringContaining("won't resume") });
      feedSdk(backend, worker, { type: "result", subtype: "error_during_execution", is_error: true });
      await waitFor(() => backend.getThread(worker)!.status === "idle", "stopped by the user");
      expect(await record("remove_queued", { messageId: waiting.messageId, revision: await revision() })).toMatchObject({ messageId: waiting.messageId });
      expect(await record("edit_queued", { messageId: third, revision: await revision(), text: "again" })).toMatch(/did not create this pause/);
      expect(await record("remove_queued", { messageId: third, revision: await revision() })).toMatchObject({ messageId: third });
      log.push(["withdrawn", backend.getQueue(worker).items.map((m) => m.text), backend.getQueue(worker).paused]);
      // Interrupting a failed thread keeps its queue from going on by itself.
      backend.resumeQueue(worker);
      await waitFor(() => backend.getThread(worker)!.status === "running", "resumed by the user");
      await record("send_message", { text: "fourth" });
      feedSdk(backend, worker, { type: "result", subtype: "error_during_execution", is_error: true });
      await waitFor(() => backend.getThread(worker)!.status === "error", "failed");
      expect((await record("get_queue", {})).pauseNotice).toContain("until a turn succeeds");
      expect(await record("interrupt_thread", { pauseQueue: true })).toMatch(/stays paused until the user resumes it/);
      expect((await record("get_queue", {})).pauseNotice).toContain("won't resume");
      log.push(["kept", backend.getQueue(worker).paused]);
      expect(await record("resume_queue", { revision: await revision() })).toMatch(/did not create this pause/);
      expect(await record("resume_queue", { revision: await revision(), userRequested: true })).toMatchObject({ paused: false });

      // The user's own pause holds what's sent to the idle thread, and only they can lift it.
      backend.pauseForUser(worker);
      feedSdk(backend, worker, { type: "result", subtype: "success", is_error: false });
      await waitFor(() => backend.getThread(worker)!.status === "idle", "idle under the user's pause");
      expect(await record("send_message", { text: "fifth" })).toMatchObject({ status: "Queued", pauseNotice: expect.stringContaining("The user paused the queue") });
      expect(await record("resume_queue", { revision: await revision() })).toMatch(/did not create this pause/);
      expect(await record("resume_queue", { revision: await revision(), userRequested: true })).toMatchObject({ paused: false });

      // Another thread's background task: only at the user's request, and only a matching one.
      const stopTask = vi.spyOn((backend as unknown as { runners: Map<string, { stopTask(id: string): Promise<void> }> }).runners.get(worker)!, "stopTask").mockResolvedValue();
      feedSdk(backend, worker, { type: "system", subtype: "task_started", task_id: "task", tool_use_id: "call", description: "test", task_type: "local_bash", is_backgrounded: true });
      const stop = { taskId: "task", toolUseId: "call", confirm: true };
      await record("stop_task", stop);
      await record("stop_task", { ...stop, toolUseId: "other", userRequested: true });
      await record("stop_task", { ...stop, taskId: "other", userRequested: true });
      a.store.updateThread(lead, { permissionMode: "plan" });
      await record("stop_task", { ...stop, userRequested: true });
      a.store.updateThread(lead, { permissionMode: "auto" });
      // Whatever the target's permissions.
      store.updateThread(worker, { permissionMode: "bypassPermissions" });
      await record("stop_task", { ...stop, userRequested: true });
      log.push(["stopped", stopTask.mock.calls]);
      transcripts.push(normalize(log, ids));
    }
    expect(transcripts[1]).toEqual(transcripts[0]);
  });

for (const path of ["server", "direct"] as const)
  it.each(["ordinary", "assistant"] as const)(`${path}: a %s lead hears a paired thread's PR news as a local one's`, async (role) => {
    const { lead, a, b, call, sides } = await pairedFixture(role, path);
    const transcripts: unknown[] = [];
    for (const [i, { backend, worker, sync }] of sides.entries()) {
      const { github, project } = [a, b][i];
      (backend as unknown as { options: { watchBatchMs: number } }).options.watchBatchMs = 10;
      const ids = new Map([[worker, "<worker>"], [`in \\"${project.name}\\"`, "in <project>"]]);
      const log: unknown[] = [];
      const record = async (name: NimisToolName, args: Record<string, unknown>) => {
        const result = await call(name, { threadId: worker, ...args });
        log.push([name, args, result]);
      };
      // The watch notes the lead got since the last look.
      // One poll is enough on the paired side; the local batch takes 10ms.
      const inbox = async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        await sync();
        const notes = a.store.listQueue(lead);
        for (const note of notes) a.store.dequeue(note.id);
        log.push(["inbox", notes.map((n) => n.text)]);
      };
      const status = { head: "a", checks: "pending" as const, running: 1, conflicts: false, unresolved: 0, review: null, failed: [] };
      github.put("acme/app", { kind: "github-pr", number: 1, title: "Change", state: "open", status });
      github.put("acme/app", { kind: "github-pr", number: 2, title: "Other", state: "open", status });
      await backend.addLink(worker, "acme/app#1", "implementing");
      await backend.addLink(worker, "acme/app#2", "implementing");
      await backend.refreshLinks(worker);
      const change = async (number: number, patch: Record<string, unknown>) => {
        github.setStatus("acme/app", number, patch);
        await backend.refreshLinks(worker);
        await inbox();
      };

      await record("watch_thread", { events: ["pr-ci"], verbosePr: "acme/app#3" });
      await record("watch_thread", { events: ["pr", "pr-ci", "pr-review"], verbosePr: "ACME/app#1" });
      await change(1, { checks: "failing", running: 0, failed: ["test"] });
      // Only the chosen PR's CI and reviews.
      await change(2, { checks: "failing", running: 0 });
      await change(1, { review: "changes-requested", unresolved: 2 });
      await change(1, { conflicts: true });
      // A watch without PR events hears none.
      await record("watch_thread", { events: ["needs-input"] });
      await change(1, { checks: "passing", failed: [] });
      // A replaced watch without verbosePr hears every linked PR's CI, after a poll too.
      await record("watch_thread", { events: ["pr-ci"] });
      await sync();
      await change(2, { checks: "passing" });
      await record("unwatch_thread", {});
      await change(2, { checks: "failing" });
      // A merge, described as it was.
      await record("watch_thread", { events: ["pr"] });
      github.setState("acme/app", 1, "merged");
      await backend.refreshLinks(worker);
      await inbox();
      await record("unwatch_thread", {});
      transcripts.push(normalize(log, ids));
    }
    expect(transcripts[1]).toEqual(transcripts[0]);
    const notes = JSON.stringify(transcripts[0]);
    for (const news of ["acme/app#1 at a — CI rollup failing (1 failed)", "Review decision changes-requested, 2 unresolved", "now conflicts", "acme/app#2 at a — CI rollup passing", "was merged"])
      expect(notes).toContain(news);
    expect(notes).not.toContain("acme/app#2 at a — CI rollup failing");
  });

for (const path of ["server", "direct"] as const)
  it.each(["ordinary", "assistant"] as const)(`${path}: a %s lead starts threads on a paired desktop as on its own`, async (role) => {
    const { lead, a, b, call, sides } = await pairedFixture(role, path);
    const transcripts: unknown[] = [];
    // The paired desktop as list_threads shows it.
    const listed = JSON.parse((await call("list_threads", {})).text) as { id: string; device?: string }[];
    const device = listed.find((t) => t.id === sides[1].worker)!.device!;
    for (const [i, { backend, name, sync }] of sides.entries()) {
      const { project } = [a, b][i];
      const ids = new Map([[`"${project.name}"`, '"<project>"'], [device, "<device>"]]);
      const log: unknown[] = [];
      const created: string[] = [];
      const start = async (args: Record<string, unknown>) => {
        const result = await call("create_thread", { ...(name === "paired" && { device }), watch: [], ...args });
        const body = result.error ? result : { ...result, text: JSON.parse(result.text) };
        if (!result.error) {
          const id = body.text.id as string;
          created.push(id);
          ids.set(id, `<thread ${created.length}>`);
          // Where it is shows only for the paired one, with what its watch hears differently, as watch_thread says.
          expect(body.text.device).toBe(name === "paired" ? device : undefined);
          expect(body.text.watch).toBe(name === "paired" && (args.watch as string[] | undefined)?.includes("finished") ? PAIRED_TURN_NEWS : undefined);
          delete body.text.device;
          delete body.text.watch;
        }
        log.push([args, body]);
      };
      await start({ project: project.name, prompt: "Probe", title: "Probe", exactTitle: true, workspace: "local", watch: ["finished", "needs-input"] });
      await start({ project: "@no-project", prompt: "General", title: "General", exactTitle: true });
      // The caller's ceiling, the project's roles and the arguments are checked where the thread starts.
      await start({ project: project.name, prompt: "Probe", workspace: "local", permissionMode: "bypassPermissions" });
      await start({ project: project.name, prompt: "Probe", workspace: "local", roleId: "missing" });
      await start({ project: project.name, prompt: " " });
      await start({ project: "@no-project", prompt: "Linked", links: [{ target: "acme/app#1" }] });
      // A settled caller still can, wherever.
      a.store.updateThread(lead, { settledAt: Date.now() });
      await start({ project: project.name, prompt: "Probe", workspace: "local" });
      a.store.updateThread(lead, { settledAt: null });
      // Only the paired desktop's own projects count there.
      expect(await call("create_thread", { ...(name === "paired" && { device }), watch: [], project: "missing", prompt: "Probe" })).toEqual({ error: true,
        text: name === "paired" ? 'No project is "missing" on that desktop.' : 'No project is "missing". list_projects shows them.' });
      await sync();
      // The new thread is a thread like any other there, watched from the start.
      for (const id of created) {
        const read = await call("get_thread", { threadId: id, compact: true });
        log.push(["read", read.error, JSON.parse(read.text).title]);
      }
      const self = JSON.parse((await call("current_thread", {})).text);
      const all = [...self.watching ?? [], ...self.watchingPaired ?? []] as { threadId: string; events: string[] }[];
      log.push(["watches", all.filter((w) => created.includes(w.threadId)).map((w) => [w.threadId, w.events])]);
      const first = backend.getThread(created[0])!;
      const { uuid: _, ...assignment } = backend.getEvents(first.id).find((e) => e.event.kind === "user")!.event as { uuid: string };
      log.push(["first", first.title, first.permissionMode, assignment]);
      // A thread on another Mac can't be a parent here.
      expect(first.parentId).toBe(name === "paired" ? null : lead);
      transcripts.push(normalize(log, ids));
    }
    expect(transcripts[1]).toEqual(transcripts[0]);
  });

for (const path of ["server", "direct"] as const)
  it.each(["ordinary", "assistant"] as const)(`${path}: a %s lead clones and adds projects on a paired desktop as on its own`, async (role) => {
    const { lead, a, b, call, sides } = await pairedFixture(role, path);
    const device = a.backend.desktops.pairedTarget(sides[1].worker)!.device;
    const transcripts: unknown[] = [];
    for (const [i, { backend, name }] of sides.entries()) {
      const { dir } = [a, b][i];
      const github = githubRemotes(dir);
      github.create("acme/tool");
      const folder = makeRepo(join(dir, "folder"));
      const where = name === "paired" ? { device } : {};
      const ids = new Map([[dir, "<dir>"], [device, "<device>"]]);
      const log: unknown[] = [];
      const add = async (args: Record<string, unknown>) => {
        const result = await call("add_project", { ...where, userRequested: true, ...args });
        const body = result.error ? result : JSON.parse(result.text);
        if (!result.error) {
          expect(body.device).toBe(name === "paired" ? device : undefined);
          delete body.device;
          if (!ids.has(body.id)) ids.set(body.id, `<project ${ids.size}>`);
        }
        log.push([args, body]);
        return body;
      };
      const others = [a, b][1 - i].backend.listProjects().length;
      const count = backend.listProjects().length;
      const cloned = await add({ repo: "acme/tool" });
      expect(await add({ repo: "https://github.com/acme/tool" })).toEqual(cloned);
      await add({ path: folder });
      await add({ path: join(dir, "missing") });
      await add({ path: "relative" });
      await add({ repo: "acme/../x" });
      github.create("other/tool");
      expect((await add({ repo: "other/tool" })).text).toMatch(/is the folder of the project tool\. .*pass cloneTo/);
      await add({ repo: "other/tool", cloneTo: "other-tool" });
      await add({ path: folder, cloneTo: "x" });
      await add({});
      a.store.updateThread(lead, { permissionMode: "plan" });
      log.push((await add({ repo: "acme/other" })).error);
      a.store.updateThread(lead, { permissionMode: "auto" });
      // On that Mac only, where the thread can start at once.
      expect([a, b][1 - i].backend.listProjects()).toHaveLength(others);
      expect(backend.listProjects()).toHaveLength(count + 3);
      const started = await call("create_thread", { ...where, project: cloned.id, prompt: "Work", workspace: "local", watch: [] });
      expect(started.error, started.text).toBe(false);
      expect(backend.getThread(JSON.parse(started.text).id)!.cwd).toBe(cloned.path);
      transcripts.push(normalize(log, ids));
    }
    expect(transcripts[1]).toEqual(transcripts[0]);
  });

for (const path of ["server", "direct"] as const)
  it.each(["ordinary", "assistant"] as const)(`${path}: a %s lead sets its idle workers' model and effort within the worker model rules without the user's request, on either Mac`, async (role) => {
    const { hold, a, b, call, sides } = await pairedFixture(role, path);
    const device = JSON.parse((await call("list_threads", {})).text).find((t: { id: string }) => t.id === sides[1].worker).device;
    const peer = [...(a.backend.desktops as unknown as { peers: Map<string, { features: string[] }> }).peers.values()][0];
    const sent = vi.spyOn(a.backend.desktops as unknown as { send(...args: unknown[]): Promise<unknown> }, "send");
    const managed = () => sent.mock.calls.map(([, , body]) => (body as { request?: { kind: string; userRequested?: boolean } }).request).filter((r) => r?.kind === "manage");
    const rules: WorkerModels = { ...DEFAULT_WORKER_MODELS, enabled: true, simple: [{ model: "claude-sonnet-5-6", effort: "low" }], complex: [{ model: "claude-opus-5-6", effort: "high" }],
      allowedModels: ["claude-sonnet-5-6", "claude-opus-5-6", "gpt-6-luna"], minEffort: "low", maxEffort: "high" };
    const transcripts: unknown[] = [];
    for (const side of sides) {
      const { backend, store, idle, sync } = side;
      const start = async (held: boolean) => {
        hold.a = hold.b = held;
        const started = await call("create_thread", { prompt: "Work", workspace: "local", watch: [], ...(side.name === "paired" ? { device, project: b.project.name } : { project: a.project.name }) });
        expect(started.error, started.text).toBe(false);
        const { id } = JSON.parse(started.text) as { id: string };
        await waitFor(() => backend.getThread(id)!.status === (held ? "running" : "idle"), "worker " + (held ? "busy" : "idle"));
        await sync();
        return id;
      };
      const worker = await start(false);
      const busy = await start(true);
      const ids = new Map([[worker, "<worker>"], [busy, "<busy>"], [idle, "<idle>"]]);
      const log: unknown[] = [];
      const change = async (fields: Record<string, unknown>, denial?: RegExp, threadId = worker, userRequested?: boolean) => {
        const before = backend.getThread(threadId)!;
        const result = await call("manage_thread", { threadId, change: fields, ...(userRequested !== undefined && { userRequested }) });
        expect(result.error, result.text).toBe(!!denial);
        if (denial) {
          expect(result.text).toMatch(denial);
          expect(backend.getThread(threadId)).toMatchObject({ model: before.model, effort: before.effort, permissionMode: before.permissionMode });
        }
        log.push([fields, result]);
      };
      const model = (name: string, level?: string) => ({ action: "model", model: name, ...(level && { effort: level }) });
      const effort = (level: string) => ({ action: "effort", effort: level });

      await change(model("claude-opus-5-6", "high"), /rules are off.*userRequested/);
      await backend.updateSettings({ workerModels: rules });
      // A worker from before the rules. Whatever changes, the pair it ends up with must fit them.
      store.updateThread(worker, { model: "claude-opus-5-5", effort: "max" });
      await change(model("claude-opus-5-6"), /low to high effort, not max.*userRequested/);
      await change(effort("high"), /claude-opus-5-5 isn't one of the models workers may use.*userRequested/);
      await change(model("claude-opus-5-6", "xhigh"), /not extra high/);
      await change(model("claude-haiku-5-5", "high"), /Haiku 5.5 isn't one of the models/);
      await change(model("gpt-6-luna", "high"), /isn't one of Claude Code's models/);
      // Both or neither: a session that refuses the effort gets its model back.
      const refusing = vi.spyOn(backend, "setEffort").mockRejectedValueOnce(new Error("Effort refused."));
      await change(model("claude-opus-5-6", "high"), /Effort refused\. The thread is on claude-opus-5-5 at max effort\./);
      refusing.mockRestore();
      await change(model("claude-opus-5-6", "high"));
      expect(backend.getThread(worker)).toMatchObject({ model: "claude-opus-5-6", effort: "high" });
      // Only an idle worker the lead started, with nothing waiting.
      await change(effort("low"), /^The worker's status is running\. It must be idle/, busy);
      await change(effort("low"), /didn't start this thread/, idle);
      store.enqueue({ id: "waiting", threadId: worker, text: "Earlier work", attachments: [], createdAt: Date.now() });
      await change(effort("low"), /^The worker's queue has messages\..*userRequested/);
      store.dequeue("waiting");
      const tasks = vi.spyOn(backend as unknown as { hasActiveTasks(id: string): boolean }, "hasActiveTasks").mockReturnValue(true);
      await change(effort("low"), /^The worker has background tasks running\./);
      tasks.mockRestore();
      // Everything else still takes the user's request, checked on the Mac holding the thread.
      for (const fields of [{ action: "delete", removeWorktree: false }, { action: "permission", permissionMode: "plan" }, { action: "compact" },
        { action: "fork", seq: 1, prompt: "continue" }, { action: "provider", provider: "codex" }, { action: "autoReview", pr: "acme/app#3", enabled: true }])
        await change(fields, /Only on the user's explicit request/);
      // One settled after its last assignment can be set up for the next.
      await backend.settleThread(worker);
      await sync();
      await change(model("claude-sonnet-5-6"));
      await change(effort("low"));
      expect(backend.getThread(worker)).toMatchObject({ model: "claude-sonnet-5-6", effort: "low" });
      if (side.name === "paired") {
        // Never sent as the user's request.
        expect(managed().length).toBeGreaterThan(0);
        expect(managed().every((r) => r!.userRequested === false)).toBe(true);
        // An earlier version there takes only the user's requests, so nothing is sent.
        const count = managed().length;
        const { features } = peer;
        peer.features = features.filter((f) => f !== "agent-worker-model/1");
        const old = await call("manage_thread", { threadId: worker, change: effort("high") });
        expect(old).toMatchObject({ error: true, text: expect.stringMatching(/older Nimis.*without the user's request/) });
        expect(await call("manage_thread", { threadId: worker, change: model("claude-opus-5-6", "high"), userRequested: true })).toMatchObject({ error: true, text: expect.stringMatching(/older Nimis/) });
        expect(managed()).toHaveLength(count);
        expect(await call("manage_thread", { threadId: worker, change: effort("high"), userRequested: true })).toMatchObject({ error: false });
        expect(managed().at(-1)!.userRequested).toBe(true);
        peer.features = features.filter((f) => f !== "agent-provider/1");
        expect(await call("manage_thread", { threadId: worker, change: { action: "provider", provider: "codex" }, userRequested: true }))
          .toMatchObject({ error: true, text: expect.stringMatching(/older Nimis.*switch a thread's provider/) });
        peer.features = features;
      }
      // The user's request goes past the rules, as before.
      await change(model("claude-opus-5-5", "max"), undefined, worker, true);
      expect(backend.getThread(worker)).toMatchObject({ model: "claude-opus-5-5", effort: "max" });
      await change(model("claude-opus-5-5"), undefined, idle, true);
      await backend.updateSettings({ providers: ["claude", "codex"] });
      vi.spyOn(backend, "providerStatus").mockReturnValue([{ provider: "claude", installed: true, path: null }, { provider: "codex", installed: true, path: null }]);
      await change({ action: "provider", provider: "codex" }, /Unsettle this thread first/, worker, true);
      backend.unsettleThread(worker);
      await sync();
      await change({ action: "provider", provider: "codex", model: "gpt-6-luna", effort: "low" }, undefined, worker, true);
      expect(backend.getThread(worker)).toMatchObject({ provider: "codex", model: "gpt-6-luna", effort: "low", permissionMode: "auto" });
      transcripts.push(normalize(log, ids));
    }
    expect(transcripts[1]).toEqual(transcripts[0]);
  });

for (const path of ["server", "direct"] as const)
  it(`${path}: refuses explicit and answer-created watch cycles through either Mac`, async () => {
    // Assistants cannot be watched. An ordinary lead can be reached through a chain.
    const { lead, a, b, sides, call } = await pairedFixture("ordinary", path);
    const [local, paired] = sides;
    const events = ["needs-input"] as const;
    b.backend.watchThread(paired.worker, paired.idle, [...events]);
    await b.backend.desktops.poll();
    await b.backend.desktops.watchPaired(paired.idle, b.backend.desktops.pairedTarget(lead)!, [...events]);
    await a.backend.desktops.watchPaired(local.worker, a.backend.desktops.pairedTarget(paired.worker)!, [...events]);
    for (const { worker, hooks, backend } of sides) {
      const outcome = hooks.requestApproval("Bash", { command: "pwd" }, "toolu_cycle", undefined, new AbortController().signal);
      await waitFor(() => backend.pendingApprovals().length === 1, "request");
      const [{ id: approvalId }] = backend.pendingApprovals();
      const refused = { error: true, text: expect.stringMatching(/round in a circle/) };
      expect(await call("watch_thread", { threadId: worker, events })).toMatchObject(refused);
      expect(await call("answer_approval", { threadId: worker, approvalId, allow: true, userRequested: true })).toMatchObject(refused);
      expect(backend.pendingApprovals().map(r => r.id)).toEqual([approvalId]);
      backend.resolveApproval(approvalId, false);
      await outcome;
    }
    expect(a.backend.watchesOf(lead).watching).toEqual([]);
    expect(a.backend.desktops.pairedWatching(lead)).toEqual([]);
    b.backend.desktops.unwatchPaired(paired.idle, lead);
    expect(await call("watch_thread", { threadId: paired.worker, events })).toMatchObject({ error: false });
  });

for (const path of ["server", "direct"] as const)
  it.each(["ordinary", "assistant"] as const)(`${path}: a %s lead manages schedules on a paired desktop as on its own`, async role => {
    const { a, b, call, sides, lead } = await pairedFixture(role, path);
    const device = a.backend.desktops.pairedThreads().find(t => t.thread.id === sides[1].idle)!.device;
    const transcripts: unknown[][] = [];
    const when = { kind: "once", at: Date.now() + 3600000 };
    for (const { name, idle, backend, store } of sides) {
      const projectId = (name === "local" ? a : b).project.id;
      const route = name === "local" ? {} : { device };
      const input = { projectId, name: "report", prompt: "report", threadId: idle, workspace: "local",
        model: "claude-haiku-5-5", permissionMode: "auto", effort: "low", when };
      const log: unknown[] = [];
      const invoke = async (tool: NimisToolName, args: Record<string, unknown>, error = false) => {
        const response = await call(tool, tool === "create_schedule" ? args : { ...route, ...args });
        expect(response.error, response.text).toBe(error);
        if (error) {
          log.push([tool, response.text]);
          return;
        }
        const result = JSON.parse(response.text);
        expect(result.device).toBe(route.device);
        delete result.device;
        log.push([tool, JSON.parse(JSON.stringify(result, (key, value) =>
          ["updatedAt", "id", "threadId", "projectId", "deleted"].includes(key) ? key : value))]);
        return result;
      };
      expect((await invoke("preview_schedule", { when })).nextRunAt).toBe(when.at);
      await invoke("create_schedule", { input: { ...input, permissionMode: "bypassPermissions" }, requestId: "no" }, true);
      expect(backend.listSchedules()).toHaveLength(0);
      const { id, updatedAt } = await invoke("create_schedule", { input, requestId: "create" });
      expect(store.getSchedule(id)?.threadId).toBe(idle);
      if (route.device) expect(a.backend.desktops.scheduleDependsOn(lead, "active")).toBe(true);
      expect((await invoke("list_schedules", { projectId })).schedules).toMatchObject([{ id, managed: true }]);
      const paused = await invoke("set_schedule_paused", { id, expectedUpdatedAt: updatedAt, paused: true });
      expect(paused.paused).toBe(true);
      if (route.device) expect(a.backend.desktops.scheduleDependsOn(lead, "active")).toBe(false);
      await invoke("delete_schedule", { id, expectedUpdatedAt: updatedAt }, true);
      const updated = await invoke("update_schedule", { id, expectedUpdatedAt: paused.updatedAt, input: { ...input, prompt: "new" } });
      const run = { id, expectedUpdatedAt: updated.updatedAt };
      expect((await invoke("run_schedule_now", run)).threadId).toBe(idle);
      await invoke("run_schedule_now", run, true);
      expect(store.getSchedule(id)?.lastThreadId).toBe(idle);
      await invoke("delete_schedule", { id, expectedUpdatedAt: store.getSchedule(id)!.updatedAt });
      expect(backend.listSchedules()).toHaveLength(0);
      transcripts.push(log);
    }
    expect(transcripts[1]).toEqual(transcripts[0]);
  });

it("waits offline, coalesces missed runs and checks the creator again before spending", async () => {
  const { a, b, call, lead, sides } = await pairedFixture("ordinary", "direct");
  const idle = sides[1].idle;
  const input = { projectId: b.project.id, name: "scheduled", prompt: "report", threadId: idle, workspace: "local",
    model: "claude-haiku-5-5", permissionMode: "auto", effort: "low", when: { kind: "cron", cron: "@hourly" } };
  const { text, error } = await call("create_schedule", { input, requestId: "one" });
  expect(error, text).toBe(false);
  const { id } = JSON.parse(text);
  const due = () => b.store.saveSchedule({ ...b.store.getSchedule(id)!, nextRunAt: Date.now() - 36000000 });
  const y = b.backend.desktops;
  const deliveries = () => b.store.listEvents(idle).filter(e => e.event.kind === "user").length;
  const before = deliveries();
  const wire = y.transport;
  y.transport = async () => { throw new Error("Offline"); };
  const run = { device: JSON.parse(text).device, id, expectedUpdatedAt: JSON.parse(text).updatedAt };
  expect((await call("run_schedule_now", run)).text).toMatch(/offline/i);
  expect(b.store.getSchedule(id)?.updatedAt).toBe(run.expectedUpdatedAt);
  due();
  await b.backend.runDueSchedules();
  expect(b.store.getSchedule(id)).toMatchObject({ paused: false, lastRunAt: null });
  expect(deliveries()).toBe(before);
  y.transport = wire;
  a.store.updateThread(lead, { settledAt: Date.now() });
  await b.backend.runDueSchedules();
  expect(b.store.getSchedule(id)).toMatchObject({ paused: false, lastError: expect.stringMatching(/settled/), nextRunAt: expect.any(Number) });
  expect(deliveries()).toBe(before);
  a.store.updateThread(lead, { settledAt: null });
  due();
  const overdue = b.store.getSchedule(id)!.nextRunAt;
  y.transport = async () => { throw new Error("Offline"); };
  await b.backend.runDueSchedules();
  expect(b.store.getSchedule(id)?.nextRunAt).toBe(overdue);
  y.transport = wire;
  await Promise.all([b.backend.runDueSchedules(), b.backend.runDueSchedules()]);
  expect(b.store.getSchedule(id)).toMatchObject({ lastThreadId: idle, lastError: null });
  expect(b.store.getSchedule(id)!.nextRunAt).toBeGreaterThan(Date.now());
  expect(deliveries()).toBe(before + 1);
  a.store.updateThread(lead, { permissionMode: "plan" });
  due();
  await b.backend.runDueSchedules();
  expect(b.store.getSchedule(id)?.lastError).toMatch(/permissions/);
  a.store.updateThread(lead, { permissionMode: "auto" });
  await y.ui({ op: "revoke", trustId: y.state().trustId! });
  due();
  await b.backend.runDueSchedules();
  expect(b.store.getSchedule(id)).toMatchObject({ paused: true, lastError: expect.stringMatching(/linked/) });
  const x = a.backend.desktops;
  await waitFor(() => !x.state().device, "revoked");
  const { invite } = await x.ui({ op: "invite", local: "https://one.demo.ts.net", remote: "https://two.demo.ts.net" });
  await y.ui({ op: "pair", invite: invite! });
  await approve(x);
  await x.poll();
  await y.poll();
  await expect(b.backend.runScheduleNow(id)).rejects.toThrow(/linked/);
  expect(deliveries()).toBe(before + 1);
});

it.each(["ordinary", "assistant"] as const)("rechecks a paired %s creator before draining a manual follow-up", async role => {
  const { a, b, call, sides, lead } = await pairedFixture(role, "server");
  const assistant = await b.backend.createAssistant({ permissionMode: "auto" });
  const threadId = sides[1].worker;
  await sides[1].sync();
  const device = a.backend.desktops.pairedThreads().find(t => t.thread.id === threadId)!.device;
  const input = { projectId: b.project.id, name: "follow up", prompt: "check", threadId,
    primaryId: assistant.id, delivery: "thread", condition: "ready", workspace: "local", when: { kind: "cron", cron: "@daily" } };
  const response = await call("create_schedule", { device, input, requestId: "follow-up" });
  expect(response.error, response.text).toBe(false);
  const { id, updatedAt } = JSON.parse(response.text);
  const run = await call("run_schedule_now", { device, id, expectedUpdatedAt: updatedAt });
  expect(run.error, run.text).toBe(false);
  expect(JSON.parse(run.text)).toMatchObject({ threadId });
  expect(b.store.listQueue(threadId)).toHaveLength(1);
  a.store.updateThread(lead, { permissionMode: "plan" });
  feedSdk(b.backend, threadId, { type: "result", subtype: "success", is_error: false });
  await waitFor(() => !!b.backend.getQueue(threadId).paused, "creator's reduced permissions");
  expect(b.backend.getQueue(threadId).paused).toMatch(/permissions/);
  expect(b.store.listQueue(threadId)).toHaveLength(1);
  a.store.updateThread(lead, { permissionMode: "auto" });
  const host = b.backend.scheduleTools["host"];
  const lookup = host.scheduleCreator!;
  vi.spyOn(host, "scheduleCreator").mockImplementationOnce(async (...args) => {
    const status = await lookup(...args);
    const s = b.store.getSchedule(id)!;
    b.store.saveSchedule({ ...s, name: "Renamed", updatedAt: s.updatedAt + 1 });
    return status;
  });
  b.backend.resumeQueue(threadId);
  await waitFor(() => !b.store.listQueue(threadId).length, "rechecked queued input");
  expect(b.backend.getEvents(threadId).filter(({ event }) => event.kind === "user" && event.scheduled?.id === id)).toHaveLength(1);
});

it("retries a queued paired one-off after a transient creator disconnect", async () => {
  const { a, b, call, sides } = await pairedFixture("ordinary", "server");
  const threadId = sides[1].worker;
  const device = a.backend.desktops.pairedThreads().find(t => t.thread.id === threadId)!.device;
  const input = { projectId: b.project.id, name: "once", prompt: "report", threadId, workspace: "local",
    when: { kind: "once", at: Date.now() + 60000 }, permissionMode: "auto", effort: "low", model: "claude-haiku-5-5" };
  const created = await call("create_schedule", { device, input, requestId: "once" });
  expect(created.error, created.text).toBe(false);
  const { id, nextRunAt } = JSON.parse(created.text);
  vi.spyOn(b.backend, "now").mockReturnValue(nextRunAt);
  b.store.enqueue({ id: "report", threadId, text: "From Nimis: PR acme/project#12 check details", attachments: [], createdAt: 1 });
  await b.backend.runDueSchedules();
  expect(b.store.listQueue(threadId)).toHaveLength(2);
  vi.spyOn(b.backend.scheduleTools["host"], "scheduleCreator").mockResolvedValueOnce(undefined);
  feedSdk(b.backend, threadId, { type: "result", subtype: "success", is_error: false });
  await waitFor(() => !!b.backend.getQueue(threadId).waitingForCreator, "offline creator");
  expect(b.backend.getQueue(threadId).paused).toBeNull();
  await waitFor(() => b.store.listQueue(threadId).length === 1, "creator reconnected");
  expect(b.backend.getQueue(threadId).waitingForCreator).toBeUndefined();
  expect(b.store.listQueue(threadId)[0].id).toBe("report");
  expect(b.backend.getEvents(threadId).filter(({ event }) => event.kind === "user" && event.scheduled?.id === id)).toHaveLength(1);
}, 20000);

it.each(["ordinary", "assistant"] as const)("rechecks visibility and paired %s authority across an interrupted turn", async role => {
  const { a, b, call, sides, lead } = await pairedFixture(role, "server");
  const assistant = await b.backend.createAssistant({ permissionMode: "auto" });
  const threadId = sides[1].worker;
  await sides[1].sync();
  const device = a.backend.desktops.pairedThreads().find(t => t.thread.id === threadId)!.device;
  const input = { projectId: b.project.id, name: "once", prompt: "check", threadId, primaryId: assistant.id,
    delivery: "thread", condition: "ready", workspace: "local", when: { kind: "once", at: Date.now() + 60000 } };
  const created = await call("create_schedule", { device, input, requestId: "once" });
  expect(created.error, created.text).toBe(false);
  const { id } = JSON.parse(created.text);
  const host = b.backend.scheduleTools["host"];
  const lookup = host.scheduleCreator!;
  vi.spyOn(host, "scheduleCreator").mockImplementationOnce(async (...args) => {
    const status = await lookup(...args);
    b.backend.setHideFromComputers(threadId, true);
    return status;
  });
  await expect(b.backend.runScheduleNow(id)).rejects.toThrow(/hidden/);
  expect(b.store.listQueue(threadId)).toHaveLength(0);
  b.backend.setHideFromComputers(threadId, false);
  await b.backend.runScheduleNow(id);
  const [message] = b.store.listQueue(threadId);
  b.backend.setSchedulePaused(id, true);
  vi.spyOn(host, "scheduleCreator").mockImplementationOnce(async (...args) => {
    const status = await lookup(...args);
    b.backend.pauseForUser(threadId);
    return status;
  });
  await expect(b.backend.sendQueuedMessage(message.id, "now")).rejects.toThrow(/Queue or conversation changed/);
  expect(b.store.getQueued(message.id)).toEqual(message);
  b.backend.resumeQueue(threadId);
  const owner = b.store.scheduleDelegation(id)!.owner;
  expect(b.backend.scheduleTools.pairedOwners(owner.slice(0, -lead.length)).active).toContain(lead);
  a.store.updateThread(lead, { permissionMode: "plan" });
  await expect(b.backend.sendQueuedMessage(message.id, "now")).rejects.toThrow(/permissions/);
  expect(b.backend.getQueue(threadId).items[0].sending).toBe(false);
  a.store.updateThread(lead, { permissionMode: "auto" });
  await b.backend.sendQueuedMessage(message.id, "now");
  if (role === "assistant") a.store.updateThread(lead, { permissionMode: "plan" });
  feedSdk(b.backend, threadId, { type: "result", subtype: "error_during_execution", is_error: true });
  await waitFor(() => !b.backend.getQueue(threadId).items[0]?.sending, "paired dispatch");
  if (role === "assistant") {
    expect(b.backend.getQueue(threadId).paused).toMatch(/permissions/);
    expect(b.store.listQueue(threadId)).toHaveLength(1);
    return;
  }
  expect(b.backend.getQueue(threadId).paused).toBeFalsy();
  expect(b.store.listQueue(threadId)).toHaveLength(0);
  expect(b.backend.getEvents(threadId).filter(({ event }) => event.kind === "user" && event.scheduled?.id === id)).toHaveLength(1);
});

it("requires schedule support and rechecks assistant follow-ups on the destination", async () => {
  const { a, b, call, sides, lead } = await pairedFixture("assistant", "server");
  const assistant = await b.backend.createAssistant({ permissionMode: "auto" });
  await sides[1].sync();
  const input = { projectId: b.project.id, name: "follow up", prompt: "check", threadId: sides[1].idle,
    primaryId: assistant.id, delivery: "thread", condition: "ready", workspace: "local", when: { kind: "idle" } };
  const args = { input, requestId: "follow-up" };
  const response = await call("create_schedule", args);
  expect(response.error, response.text).toBe(false);
  const { id } = JSON.parse(response.text);
  const api = createHandlers(b.backend, { pickDirectory: vi.fn(), openPath: vi.fn(), launch: vi.fn(), speech: new FakeSpeech(() => {}) });
  await api.setSchedulePaused(id, true);
  await api.updateSchedule(id, { ...b.store.getSchedule(id)!, name: "Updated" });
  await api.setSchedulePaused(id, false);
  expect(b.store.getSchedule(id)).toMatchObject({ paused: false, name: "Updated" });
  b.store.saveSchedule({ ...b.store.getSchedule(id)!, nextRunAt: Date.now() - 1000 });
  const resumes = (a.backend as unknown as { resumes: Map<string, unknown> }).resumes;
  resumes.set(lead, {});
  await b.backend.runDueSchedules();
  expect(b.store.getSchedule(id)).toMatchObject({ paused: false, lastThreadId: null });
  resumes.delete(lead);
  await b.backend.runDueSchedules();
  expect(b.store.getSchedule(id)).toMatchObject({ lastThreadId: sides[1].idle, lastError: null });
  for (const peer of (a.backend.desktops as unknown as { peers: Map<string, { features: string[] }> }).peers.values())
    peer.features = peer.features.filter(f => f !== "agent-schedules/1");
  expect(await call("create_schedule", args)).toMatchObject({ error: true, text: expect.stringMatching(/Update Nimis/) });
  expect(a.backend.listSchedules()).toHaveLength(0);
});

it.each(["regular", "worker"])("refreshes the paired creator after repository lookup for %s launches", async kind => {
  const { a, b, call, lead, sides } = await pairedFixture("ordinary", "direct");
  const device = a.backend.desktops.pairedThreads().find(t => t.thread.id === sides[1].idle)!.device;
  const projectId = b.project.id;
  const destination = kind === "regular" ? { model: "claude-haiku-5-5", permissionMode: "auto", effort: "low" } : {
    primaryId: (await b.backend.createAssistant({ permissionMode: "auto" })).id, delivery: "worker", condition: "ready",
    roleId: b.backend.createTemplate({ kind: "role", projectId, name: "Reporter", text: "Summarize.",
      workspace: null, permissionMode: null, effort: null, model: null }).id,
  };
  const input = { ...destination, projectId, name: "check", prompt: "report", threadId: null, workspace: "local",
    when: { kind: "once", at: Date.now() + 3600000 } };
  const response = await call("create_schedule", { device, input, requestId: "new" });
  expect(response.error, response.text).toBe(false);
  const { id } = JSON.parse(response.text);
  const before = b.backend.listThreads().map(t => t.id);
  const lookup = vi.spyOn(b.backend["threadLinks"], "lookUpGitHubRepo")
    .mockImplementationOnce(async () => {
      a.store.updateThread(lead, { permissionMode: "plan" });
      return null;
    });
  b.store.saveSchedule({ ...b.store.getSchedule(id)!, nextRunAt: Date.now() - 1 });
  await b.backend.runDueSchedules();
  expect(lookup).toHaveBeenCalled();
  expect(b.store.getSchedule(id)?.lastError).toMatch(/permissions/);
  expect(b.backend.listThreads().map(t => t.id)).toEqual(before);
  a.store.updateThread(lead, { permissionMode: "auto" });
  const retry = await call("create_schedule", { device, input: { ...input, prompt: "retry" }, requestId: "retry" });
  expect(retry.error, retry.text).toBe(false);
  const next = JSON.parse(retry.text).id;
  b.store.saveSchedule({ ...b.store.getSchedule(next)!, nextRunAt: Date.now() - 1 });
  const changing = (a.backend as unknown as { changingPermissions: Map<string, unknown> }).changingPermissions;
  lookup.mockImplementationOnce(async () => {
    changing.set(lead, {});
    return null;
  });
  await b.backend.runDueSchedules();
  expect(b.store.getSchedule(next)).toMatchObject({ paused: false, lastThreadId: null });
  expect(b.backend.listThreads()).toHaveLength(before.length);
  changing.delete(lead);
  const retryAt = b.store.getSchedule(next)!.nextRunAt;
  expect(retryAt).not.toBeNull();
  vi.spyOn(b.backend, "now").mockReturnValue(Math.max(Date.now(), retryAt!));
  await b.backend.runDueSchedules();
  const launched = b.store.getSchedule(next)!;
  expect(launched.lastError).toBeNull();
  expect(b.backend.getThread(launched.lastThreadId!)?.projectId).toBe(projectId);
  expect(b.backend.listThreads()).toHaveLength(before.length + 1);
});

it("enforces privacy, delegation and user-requested changes on an explicit device", async () => {
  const { a, b, call, lead, sides } = await pairedFixture("ordinary", "direct");
  const device = a.backend.desktops.pairedThreads().find(t => t.thread.id === sides[1].idle)!.device;
  const projectId = b.project.id;
  const hidden = withhold(b.store, (await b.backend.createThread({ projectId, workspace: "local", fromUser: true, prompt: "private" })).id);
  const input = { projectId, threadId: sides[1].idle, prompt: "report", name: "check", workspace: "local",
    model: "claude-haiku-5-5", permissionMode: "auto", effort: "low", when: { kind: "idle" } };
  const create = { device, requestId: "idle", userRequested: true };
  expect((await call("create_schedule", { ...create, input: { ...input, threadId: hidden.id } })).error).toBe(true);
  const inbound = vi.spyOn(a.backend.desktops, "inbound").mockReturnValue(true);
  expect((await call("create_schedule", { ...create, input: { ...input, threadId: null, when: { kind: "cron", cron: "@daily" } } })).text).toMatch(/cannot delegate/);
  inbound.mockRestore();
  expect(b.backend.listSchedules()).toHaveLength(0);
  const peer = a.backend.desktops.pairedTarget(input.threadId)!.p;
  const host = peer.host;
  peer.host = undefined;
  expect((await call("create_schedule", { ...create, input: { ...input, when: { kind: "cron", cron: "@daily" } } })).text).toMatch(/both directions/);
  const result = await call("create_schedule", { ...create, input });
  peer.host = host;
  expect(result.error, result.text).toBe(false);
  const { id, updatedAt } = JSON.parse(result.text);
  expect(b.store.getSchedule(id)?.creatorId).toBeUndefined();
  const change = { device, id, expectedUpdatedAt: updatedAt, input: { ...input, prompt: "changed" } };
  expect((await call("update_schedule", change)).error).toBe(true);
  a.store.updateThread(lead, { permissionMode: "plan" });
  expect((await call("update_schedule", { ...change, userRequested: true })).text).toMatch(/plan mode/);
  expect(b.store.getSchedule(id)?.prompt).toBe("report");
  a.store.updateThread(lead, { permissionMode: "auto" });
  expect((await call("update_schedule", { ...change, userRequested: true })).error).toBe(false);
  expect(b.store.getSchedule(id)?.prompt).toBe("changed");
});

it.each([0, 1])("rechecks a requester interrupted while looking up the paired creator (side %i)", async side => {
  const { b, call, sides } = await pairedFixture("ordinary", "direct");
  const input = { projectId: b.project.id, name: "check", prompt: "report", threadId: sides[1].idle, workspace: "local",
    primaryId: (await b.backend.createAssistant({ permissionMode: "auto" })).id, delivery: "thread", condition: "ready",
    when: { kind: "cron", cron: "@daily" } };
  await sides[1].sync();
  const response = await call("create_schedule", { input, requestId: "interrupt" });
  expect(response.error, response.text).toBe(false);
  const { id } = JSON.parse(response.text);
  const paused = b.backend.setSchedulePaused(id, true);
  const editor = sides[side];
  const device = side === 0 ? JSON.parse(response.text).device : undefined;
  const interrupted = (editor.backend as unknown as { interrupted: Set<string> }).interrupted;
  const request = () => editor.hooks.nimis.call("set_schedule_paused", {
    device,
    id, expectedUpdatedAt: paused.updatedAt, paused: false, userRequested: true,
  });
  const check = b.backend.desktops.scheduleCreator.bind(b.backend.desktops);
  vi.spyOn(b.backend.desktops, "scheduleCreator").mockImplementationOnce(async (...args) => {
    const status = await check(...args);
    interrupted.add(editor.worker);
    return status;
  });
  expect((await request()).isError).toBe(true);
  expect(b.store.getSchedule(id)).toMatchObject({ paused: true, updatedAt: paused.updatedAt });
  interrupted.delete(editor.worker);
  expect((await request()).isError).toBeFalsy();
  expect(b.store.getSchedule(id)?.paused).toBe(false);
});

it("keeps regular editor controls offline and refuses Run now interrupted during setup", async () => {
  const { a, b, call, sides, lead } = await pairedFixture("ordinary", "direct");
  const device = a.backend.desktops.pairedThreads().find(t => t.thread.id === sides[1].idle)!.device;
  const input = { projectId: b.project.id, name: "check", prompt: "report", threadId: null, workspace: "local",
    model: "claude-haiku-5-5", permissionMode: "auto", effort: "low", when: { kind: "cron", cron: "@daily" } } as const;
  const response = await call("create_schedule", { device, input, requestId: "manual" });
  expect(response.error, response.text).toBe(false);
  const { id, updatedAt } = JSON.parse(response.text);
  const interrupted = (a.backend as unknown as { interrupted: Set<string> }).interrupted;
  vi.spyOn(b.backend["threadLinks"], "lookUpGitHubRepo")
    .mockImplementationOnce(async () => {
      interrupted.add(lead);
      return null;
    });
  const before = b.backend.listThreads().length;
  expect((await call("run_schedule_now", { device, id, expectedUpdatedAt: updatedAt })).error).toBe(true);
  expect(interrupted.has(lead)).toBe(true);
  expect(b.backend.listThreads()).toHaveLength(before);
  interrupted.delete(lead);
  const api = createHandlers(b.backend, { pickDirectory: vi.fn(), openPath: vi.fn(), launch: vi.fn(), speech: new FakeSpeech(() => {}) });
  const wire = b.backend.desktops.transport;
  b.backend.desktops.transport = async () => { throw new Error("offline"); };
  await api.setSchedulePaused(id, true);
  await api.updateSchedule(id, { ...input, name: "edited" });
  await api.setSchedulePaused(id, false);
  expect(b.store.getSchedule(id)).toMatchObject({ name: "edited", paused: false });
  await api.setSchedulePaused(id, true);
  const paused = b.store.getSchedule(id)!;
  const resume = await sides[1].hooks.nimis.call("set_schedule_paused", {
    id, expectedUpdatedAt: paused.updatedAt, paused: false, userRequested: true,
  });
  expect(resume.isError).toBeFalsy();
  expect(b.store.getSchedule(id)?.paused).toBe(false);
  await expect(b.backend.runScheduleNow(id)).rejects.toThrow(/offline/);
  b.backend.desktops.transport = wire;
  await b.backend.runScheduleNow(id);
  expect(b.backend.listThreads()).toHaveLength(before + 1);
});

it("keeps the newer dependency across a late listing and offline restart until the destination deletes it", async () => {
  const { a, b, call, sides, lead } = await pairedFixture("ordinary", "direct");
  const x = a.backend.desktops;
  const device = x.pairedTarget(sides[1].idle)!.device;
  const projectId = a.project.id;
  a.backend.updateProject(projectId, { name: b.project.name });
  const wire = x.transport;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let delayed = false;
  x.transport = async (...args) => {
    const reply = await wire(...args);
    if (args[1] === "human" && !delayed) {
      delayed = true;
      await held;
    }
    return reply;
  };
  const list = call("list_schedules", { device, projectId });
  await waitFor(() => delayed, "listing held");
  const input = { projectId, name: "check", prompt: "report", threadId: sides[1].idle, workspace: "local",
    model: "claude-haiku-5-5", permissionMode: "auto", effort: "low", when: { kind: "cron", cron: "@daily" } };
  const result = await call("create_schedule", { input, requestId: "translate" });
  release();
  expect((await list).error).toBe(false);
  expect(result.error, result.text).toBe(false);
  const { id } = JSON.parse(result.text);
  expect(b.store.getSchedule(id)?.projectId).toBe(b.project.id);
  expect(x.scheduleDependsOn(lead, "active")).toBe(true);
  feedSdk(a.backend, lead, { type: "result", subtype: "success", is_error: false });
  await waitFor(() => a.statusOf(lead) === "idle", "creator stopped");
  const settled = await a.backend.settleAtUserRequest(lead, sides[0].worker);
  expect(settled.left.join(" ")).toMatch(/paired desktops/);
  const restored = new Desktops(a.backend, a.store);
  try {
    expect(restored.scheduleDependsOn(lead, "needed")).toBe(true);
    b.backend.deleteSchedule(id);
    restored.transport = (_, ...args) => b.backend.desktops.receive(...args);
    await restored.poll();
    expect(restored.scheduleDependsOn(lead, "needed")).toBe(false);
  } finally {
    restored.shutdown();
  }
});

it("does not turn a repository named @no-project into general tasks and distinguishes lost replies", async () => {
  const { a, b, call, sides } = await pairedFixture("ordinary", "direct");
  const x = a.backend.desktops;
  const device = x.pairedTarget(sides[1].idle)!.device;
  a.backend.updateProject(a.project.id, { name: "@no-project" });
  const when = { kind: "cron", cron: "@daily" };
  const input = { projectId: a.project.id, name: "check", prompt: "report", threadId: null, workspace: "local",
    model: "claude-haiku-5-5", permissionMode: "auto", effort: "low", when };
  const create = { device, input, requestId: "reserved" };
  expect((await call("create_schedule", create)).text).toMatch(/No project/);
  expect(b.backend.listSchedules()).toHaveLength(0);
  const wire = x.transport;
  x.transport = async (...args) => {
    await wire(...args);
    throw new Error("Lost reply");
  };
  expect((await call("preview_schedule", { device, when })).text).not.toMatch(/outcome is unknown/);
  expect((await call("list_schedules", { device, projectId: b.project.id })).text).not.toMatch(/outcome is unknown/);
  expect((await call("create_schedule", { ...create, input: { ...input, projectId: b.project.id } })).text).toMatch(/outcome is unknown.*list_schedules/);
  expect(b.backend.listSchedules()).toHaveLength(1);
});

for (const path of ["server", "direct"] as const)
  it.each(["ordinary", "assistant"] as const)(`${path}: a %s lead follows and completes its own workers on either Mac`, async role => {
    const { lead, a, b, call, sides, hold } = await pairedFixture(role, path);
    const device = a.backend.desktops.pairedTarget(sides[1].idle)!.device;
    const leadObserver = sides[0].hooks.nimis;
    const transcripts: unknown[] = [];
    const workers: [Backend, string][] = [];
    const held: [Backend, string][] = [];
    hold.a = hold.b = false;
    for (const [i, { backend, name, store, sync, idle }] of sides.entries()) {
      const { github, dir } = [a, b][i];
      const project = await backend.addProject(makeClone(dir).clone);
      const log: unknown[] = [];
      const start = async (workspace: string, review?: string) => {
        const started = await call("create_thread", { project: project.name, workspace, prompt: "Explain",
          ...(review && { links: [{ target: review, role: "reviewing" }] }), watch: workspace === "worktree" ? ["failed"] : [], ...(name === "paired" && { device }) });
        expect(started.error, started.text).toBe(false);
        const id = JSON.parse(started.text).id as string;
        await waitFor(() => backend.getThread(id)?.status === "idle", "worker done");
        await sync();
        return id;
      };
      const id = await start("local");
      const status = { head: "a", checks: "pending" as const, running: 1, conflicts: false, unresolved: 0, review: null, failed: [] };
      github.put("acme/app", { kind: "github-pr", number: 1, title: "Change", state: "open", status });
      const ref = "acme/app#1";
      for (const t of [id, idle]) {
        await backend.addLink(t, ref, "implementing");
        await backend.refreshLinks(t);
      }
      const events = ["finished", "failed", "stopped", "needs-input", "pr"];
      const watch = async (threadId: string, extra = {}) => {
        const result = await call("watch_thread", { threadId, events, followPr: ref, continueOnPass: true, maxTurns: 2, ...extra });
        log.push(result);
        return result;
      };
      expect((await watch(id, { events: ["pr"] })).error).toBe(true);
      expect((await watch(idle)).error).toBe(true);
      expect(await watch(idle, { userRequested: true })).toMatchObject({ error: false, text: expect.stringMatching(/you now own this worker's PR follow-up/) });
      expect((await watch(idle, { userRequested: true })).text).not.toMatch(/you now own/);
      expect((await call("watch_thread", { threadId: idle, events: ["finished"] })).error).toBe(false);
      expect(backend.getThread(idle)?.links[0].conflictResolution?.paused).toBe(true);
      store.pauseConflict(ref, false);
      await call("unwatch_thread", { threadId: idle });
      store.updateThread(id, { permissionMode: "bypassPermissions" });
      expect((await watch(id)).error).toBe(true);
      store.updateThread(id, { permissionMode: "auto" });
      expect((await watch(id)).error).toBe(false);
      expect((await watch(id, { maxTurns: 9 })).error).toBe(false);
      expect(backend.prFollowUp(id)).toMatchObject({ parent: lead, remaining: 2 });
      github.setStatus("acme/app", 1, { checks: "passing", running: 0 });
      await backend.refreshLinks(id);
      await waitFor(() => backend.prFollowUp(id)?.remaining === 1, "paid follow-up");
      log.push(backend.prFollowUp(id));
      await call("unwatch_thread", { threadId: id });
      await waitFor(() => !backend.prFollowUp(id), "revoked");
      expect(backend.getThread(id)?.links[0].conflictResolution?.paused).toBe(true);
      await waitFor(() => backend.getThread(id)?.status === "idle", "automatic turn ended");
      backend.sendMessage(id, "New instructions");
      await waitFor(() => backend.getThread(id)?.status === "idle", "instructions delivered");
      await sync();
      expect(await watch(id)).toMatchObject({ error: true, text: expect.stringMatching(/Instructions changed/) });
      expect(backend.prFollowUp(id)).toBeUndefined();

      const local = await start("local", ref);
      const inspect = async () => JSON.parse((await call("get_thread", { threadId: local })).text).completionToken;
      expect((await call("watch_thread", { threadId: local, events: ["pr-ci"], verbosePr: ref })).error).toBe(false);
      expect(await inspect()).toBeUndefined();
      expect((await call("watch_thread", { threadId: local, events: ["finished", "failed", "pr"] })).error).toBe(false);
      backend.setAutoSettle(local, false);
      expect(await inspect()).toBeUndefined();
      backend.setAutoSettle(local, true);
      const completionToken = await inspect();
      expect(completionToken).toBeTruthy();
      const completed = await call("complete_worker", { threadId: local, completionToken, fullyResolved: true });
      expect(completed.error).toBe(false);
      expect(backend.getThread(local)?.settledAt).toBeNull();
      workers.push([backend, local]);

      const threadId = await start("worktree");
      workers.push([backend, threadId]);
      await waitFor(() => {
        const end = backend.getEvents(threadId).find(e => e.event.kind === "turn-end");
        return !!end && !!store.turnCommit(threadId, end.seq);
      }, "worktree commit");
      const read = async (compact: boolean) => JSON.parse((await call("get_thread", { threadId, compact })).text).completionToken;
      expect(await read(true)).toBeUndefined();
      const competingRead = async () => JSON.parse((await leadObserver.call("get_thread", { threadId })).content[0].text).completionToken;
      await leadObserver.call("watch_thread", { threadId, events: ["finished"] });
      expect(await read(false)).toBeUndefined();
      await leadObserver.call("unwatch_thread", { threadId });
      await sync();
      // A parent can supersede an observer's unconfirmed review.
      expect(await competingRead()).toBeTruthy();
      const token = await read(false);
      expect(token).toBeTruthy();
      expect(await competingRead()).toBeUndefined();
      for (const completionToken of ["wrong", token]) log.push(await call("complete_worker", { threadId, completionToken, fullyResolved: true }));
      expect(log.at(-2)).toMatchObject({ error: true });
      expect(log.at(-1)).toMatchObject({ error: false });
      expect(backend.getThread(threadId)?.settledAt).toBeNull();
      expect(await competingRead()).toBeUndefined();

      // A different parent may have its own watch. Only a user-requested takeover can complete it.
      const another = async () => {
        const t = await backend.createThread({ projectId: project.id, workspace: "worktree", prompt: "Explain" }, idle, ["finished"]);
        await waitFor(() => {
          const end = backend.getEvents(t.id).find(e => e.event.kind === "turn-end");
          return !!end && !!store.turnCommit(t.id, end.seq);
        }, "other assignment");
        await sync();
        const completionToken = JSON.parse((await call("get_thread", { threadId: t.id })).text).completionToken;
        expect(completionToken).toBeTruthy();
        const args = { threadId: t.id, completionToken, fullyResolved: true };
        const denied = await call("complete_worker", args);
        expect(denied).toMatchObject({ error: true, text: expect.stringMatching(/Another thread delegated/) });
        const allowed = await call("complete_worker", { ...args, userRequested: true });
        expect(allowed).toMatchObject({ error: false, text: expect.stringMatching(/user's request although another thread delegated it\./) });
        log.push(denied, allowed);
        return t.id;
      };
      workers.push([backend, await another()]);
      const guarded = await another();
      held.push([backend, guarded]);
      if (name === "paired" && (path === "direct" || role === "assistant")) {
        const verify = backend.desktops.checkReport.bind(backend.desktops);
        vi.spyOn(backend.desktops, "checkReport").mockImplementation(async (...args) => {
          if (args[1] === guarded) {
            // Recheck instructions and permissions on clean checkouts, and Git on a dirty one.
            if (role === "assistant") {
              await waitFor(() => workers.every(([b, w]) => !!b.getThread(w)?.settledAt), "other workers settled");
              if (path === "server") a.store.updateThread(lead, { permissionMode: "plan" });
              else a.backend.sendUserMessage(lead, "More work");
            } else writeFileSync(join(backend.getThread(guarded)!.cwd, "keep"), "mine");
          }
          return verify(...args);
        });
      } else {
        const watchResult = await leadObserver.call("watch_thread", { threadId: guarded, events: ["finished"] });
        expect(watchResult.isError).toBeFalsy();
      }
      transcripts.push(log);
    }
    expect(transcripts[1]).toEqual(transcripts[0]);
    const attempts = [a, b].map(({ backend }) => vi.spyOn(backend["workerReviews"] as unknown as {
      settleReviewedWorker(...args: unknown[]): Promise<void>;
    }, "settleReviewedWorker"));
    feedSdk(a.backend, lead, { uuid: "reply", type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Done" }] } });
    feedSdk(a.backend, lead, { uuid: "end", type: "result", subtype: "success", is_error: false, result: "Done", total_cost_usd: 0 });
    for (const [backend, id] of workers) await waitFor(() => !!backend.getThread(id)?.settledAt, "settled after report");
    for (const attempt of attempts) {
      await waitFor(() => attempt.mock.calls.length === 4, "all settlement checks started");
      await Promise.all(attempt.mock.results.map(r => r.value));
    }
    for (const [backend, id] of held) expect(backend.getThread(id)?.settledAt).toBeNull();
  }, 60_000);

for (const path of ["server", "direct"] as const)
  it.each(["ordinary", "assistant"] as const)(`${path}: a %s steers a paired assistant, and sends an ordinary message once when it can't`, async role => {
    const { call, lead, a, b, sides } = await pairedFixture(role, path);
    const { id: threadId } = await b.backend.createAssistant({ permissionMode: "auto" });
    b.backend.sendMessage(threadId, "hello");
    await waitFor(() => b.statusOf(threadId) === "running", "assistant running");
    await sides[1].sync();
    const send = async (text: string, delivery = "steer") => {
      const { error, text: receipt } = await call("send_message", { threadId, text, delivery });
      return { error, receipt: receipt.startsWith("{") ? JSON.parse(receipt) : receipt };
    };
    const sent = (text: string) => b.backend.getEvents(threadId).filter(e => e.event.kind === "user" && e.event.text.includes(text));
    const queued = (text: string) => b.store.listQueue(threadId).filter(m => m.text.includes(text));
    const waits = { error: false, receipt: { status: "Queued", reason: expect.stringMatching(/^Not steered\./) } };
    expect(await send("steered")).toMatchObject({ error: false, receipt: { status: "Steering requested" } });
    expect(sent("steered").map(e => e.event)).toMatchObject([{ delegatedBy: lead }]);

    // A lost reply follows delivery, so nothing is sent again.
    const desktops = a.backend.desktops as unknown as { send: (...args: unknown[]) => Promise<unknown> };
    const deliver = desktops.send.bind(desktops);
    const loseReply = async (text: string) => {
      const wire = vi.spyOn(desktops, "send").mockImplementationOnce(async (...args) => { await deliver(...args); throw new Error("Connection reset."); });
      expect(await send(text)).toMatchObject({ error: true, receipt: expect.stringMatching(/outcome is unknown.*Don't send it again/) });
      expect(wire).toHaveBeenCalledOnce();
      wire.mockRestore();
      return [sent(text).length, queued(text).length];
    };
    expect(await loseReply("lost steer")).toEqual([1, 0]);
    // One that never left can be sent again.
    const offline = vi.spyOn(desktops, "send");
    const refused = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED", syscall: "connect" }) });
    offline.mockRejectedValueOnce(refused);
    expect(await send("never left")).toMatchObject({ error: true, receipt: "Not sent. fetch failed. You can send it again." });
    expect([...sent("never left"), ...queued("never left")]).toEqual([]);
    // Losing the route on an open connection may follow delivery.
    offline.mockRejectedValueOnce(Object.assign(new Error("read EHOSTUNREACH"), { code: "EHOSTUNREACH", syscall: "read" }));
    expect(await send("may have left")).toMatchObject({ error: true, receipt: expect.stringMatching(/outcome is unknown.*Don't send it again/) });
    offline.mockRestore();
    expect(await send("never left")).toMatchObject({ error: false, receipt: { status: "Steering requested" } });
    expect(sent("never left")).toHaveLength(1);

    // An older owner refuses the steer, so it isn't asked.
    const p = a.backend.desktops.pairedTarget(threadId)!.p;
    const { features } = p;
    p.features = features.filter(f => f !== "steer-assistant/1");
    // Its schema refuses fields it doesn't know.
    const requests = vi.spyOn(a.backend.desktops, "agent");
    expect(await send("older")).toMatchObject(waits);
    a.store.updateThread(lead, { permissionMode: "plan" });
    expect(await send("planning for it")).toMatchObject(waits);
    a.store.updateThread(lead, { permissionMode: "auto" });
    expect(requests.mock.calls.map(([, , request]) => request)).toEqual(["older", "planning for it"].map(text => ({ kind: "send", text })));
    requests.mockRestore();
    expect([sent("older").length, queued("older").length]).toEqual([0, 1]);
    expect(await loseReply("lost message")).toEqual([0, 1]);
    p.features = features;

    // One the sender's own state kept from steering stays ahead of its later steers.
    a.store.updateThread(lead, { permissionMode: "plan" });
    expect(await send("use X")).toMatchObject(waits);
    a.store.updateThread(lead, { permissionMode: "auto" });
    expect(await send("scratch that, use Y")).toMatchObject(waits);
    expect(sent("use ")).toEqual([]);
    expect(queued("use ").map(m => m.text)).toEqual([expect.stringContaining("use X"), expect.stringContaining("use Y")]);

    expect(await send("idle only", "idleOnly")).toMatchObject({ error: true, receipt: expect.stringContaining("other threads can't control the assistant") });
    expect([...sent("idle only"), ...queued("idle only")]).toEqual([]);

    // The owner holds the sender to its own permissions, unless the user asked.
    const above = (await b.backend.createAssistant({ permissionMode: "bypassPermissions", profile: { name: "Above", instructions: "" } })).id;
    b.backend.sendMessage(above, "hello");
    await waitFor(() => b.statusOf(above) === "running", "second assistant running");
    await sides[1].sync();
    const steerAbove = async (args: object) => JSON.parse((await call("send_message", { threadId: above, delivery: "steer", ...args })).text);
    expect(await steerAbove({ text: "requested", userRequested: true })).toMatchObject({ status: "Steering requested", note: expect.stringMatching(/higher permissions/) });
    expect(await steerAbove({ text: "unasked" })).toMatchObject(waits.receipt);
    expect(b.store.listQueue(above).map(m => m.text)).toEqual([expect.stringContaining("unasked")]);

    // The user's own waiting message goes first.
    b.store.dequeue(b.store.listQueue(above)[0].id);
    b.backend.sendUserMessage(above, "mine first");
    expect(await steerAbove({ text: "behind the user", userRequested: true })).toMatchObject(waits.receipt);
    expect(b.store.listQueue(above).map(m => m.text)).toEqual(["mine first", expect.stringContaining("behind the user")]);
  });

it("starts a paired assistant's idle turn with a steer, once", async () => {
  const { call, lead, b, sides } = await pairedFixture("ordinary", "server");
  const { id: threadId } = await b.backend.createAssistant({ permissionMode: "auto" });
  await sides[1].sync();
  expect(await call("send_message", { threadId, text: "wake up", delivery: "steer" })).toEqual({ error: false, text: "Sent." });
  const sent = b.backend.getEvents(threadId).filter(e => e.event.kind === "user" && e.event.text.includes("wake up"));
  expect(sent.map(e => e.event)).toMatchObject([{ delegatedBy: lead }]);
  expect(b.store.listQueue(threadId)).toEqual([]);
});

/** Tools that take a linked desktop's threads or name one, each probed above, in desktops.test.ts or in mcpParity.test.ts. */
const LINKED = [
  "add_project", "answer_approval", "answer_question", "complete_worker", "create_schedule", "create_thread", "delete_schedule",
  "desktop_work", "edit_queued", "get_changes", "get_diff", "get_events", "get_queue", "get_thread", "interrupt_thread",
  "list_schedules", "list_tasks", "manage_desktop_work", "manage_thread", "move_queued", "preview_schedule", "read_message",
  "remove_queued", "rename_thread", "resume_queue", "run_schedule_now", "search_thread", "send_message", "set_schedule_paused",
  "settle_thread", "snooze_thread", "stop_task", "unsettle_thread", "unsnooze_thread", "unwatch_thread", "update_schedule", "watch_thread",
] as const satisfies readonly NimisToolName[];
/**
 * Tools thisDesktopOnly can't cover, each with its reason. The device change_theme takes is a paired phone
 * or browser. The others name threads in other arguments and refuse a linked desktop's as unknown. A new
 * tool belongs here only if it takes no linked desktop's thread as `threadId`, and must refuse one clearly itself.
 */
const EXEMPT = ["ask_user", "change_theme", "wake_user", "propose_assistant_settings"] as const satisfies readonly NimisToolName[];

it("has every tool that names a thread or device support linked desktops or refuse them", async () => {
  const { a, sessions } = await setup();
  await a.backend.updateSettings({ buildSlots: 1 });
  const lead = await a.backend.createThread({ projectId: a.project.id, workspace: "local", prompt: "lead" });
  await waitFor(() => sessions.has(lead.id), "lead active");
  const { tools } = sessions.get(lead.id)!.nimis.server();
  expect(tools.map(t => t.name).sort()).toEqual([...NIMIS_TOOL_NAMES].sort());
  const names = (schema: unknown): string[] => !schema || typeof schema !== "object" ? []
    : Object.entries(schema).flatMap(([key, value]) => [...key === "properties" ? Object.keys(value as object) : [], ...names(value)]);
  const targeting = tools.filter(t => names(z.toJSONSchema(z.object(t.shape), { io: "input", unrepresentable: "any" })).some(n => /thread|device|desktop|primaryId/i.test(n)))
    .map(t => t.name as NimisToolName);
  const declared = NIMIS_TOOL_NAMES.filter(name => thisDesktopOnly(name) !== undefined);
  expect([...LINKED, ...EXEMPT, ...declared].sort(), "Probe a new tool on linked desktops and list it in LINKED, or give it a thisDesktopOnly reason").toEqual(targeting.sort());
  for (const name of declared) {
    expect(thisDesktopOnly(name), name).toMatch(/\w.*\.$/);
    // The shared refusal reads this argument.
    expect(Object.keys(tools.find(t => t.name === name)!.shape), name).toContain("threadId");
  }
});

for (const path of ["server", "direct"] as const)
  it.each(["ordinary", "assistant"] as const)(`${path}: keeps a %s lead's dashboard to this desktop`, async role => {
    const { a, b, call, sides: [local, paired] } = await pairedFixture(role, path);
    const ask = (threadId: string) => call("ask_user", {
      question: "Which list comes first?", context: "There are two.", recommended: "Bookings", why: "It's used most.", userRequested: true,
      options: [{ label: "Bookings", consequence: "Receipts are below." }, { label: "Receipts", consequence: "Bookings are below." }],
      decidedForNow: { costNow: "One turn", until: "never", reliedOnBy: [{ label: "The menu", threadId }] },
    });
    const device = a.backend.desktops.pairedTarget(paired.idle)!.device;
    expect((await ask(paired.idle)).text).toContain(`that thread is on ${device}, and the dashboard covers only threads on this computer`);
    expect((await ask(local.idle)).text).toContain("your choice for now");
    // Its workers there have dashboards of their own.
    b.store.dashboard.add({ body: { kind: "question" } as never, ...b.backend.dashboard.about(b.backend.getThread(paired.idle)!) }, 1);
    expect((JSON.parse((await call("list_dashboard", { scope: "all" })).text) as { items: unknown[] }).items).toHaveLength(1);
  });

for (const path of ["server", "direct"] as const)
  it.each(["ordinary", "assistant"] as const)(`${path}: refuses a %s lead's tools that work only on this desktop for a paired thread`, async role => {
    const { a, b, call, sides: [local, paired] } = await pairedFixture(role, path);
    const args: Partial<Record<NimisToolName, Record<string, unknown>>> = {
      link: { target: "ABC-1" }, unlink: { link: "ABC-1" }, set_link_role: { link: "ABC-1", role: "reviewing" },
      change_settings: { autoSettle: false, wakeAlarms: true, userRequested: true },
    };
    const declared = NIMIS_TOOL_NAMES.filter(name => thisDesktopOnly(name) !== undefined);
    expect(Object.keys(args).sort(), "Add arguments for the new tool").toEqual([...declared].sort());
    await b.backend.addLink(paired.idle, "ABC-1", "implementing");
    const device = a.backend.desktops.pairedTarget(paired.idle)!.device;
    const state = () => [a.backend.getSettings(), b.backend.getSettings(), b.backend.getThread(paired.idle)];
    const before = structuredClone(state());
    const refused = async () => {
      for (const name of declared)
        expect(await call(name, { ...args[name], threadId: paired.idle }), name).toEqual({ error: true,
          text: `That thread is on ${device}, and this tool works only with threads on this desktop. ${thisDesktopOnly(name)}` });
    };
    await refused();
    // Reconnecting wouldn't help, so an unreachable desktop gets the same refusal.
    a.backend.desktops.transport = async () => { throw Object.assign(new Error("Offline"), { code: "ECONNREFUSED" }); };
    await paired.sync();
    expect(() => a.backend.desktops.pairedTarget(paired.idle)).toThrow(/offline/);
    await refused();
    expect(state()).toEqual(before);
    // Threads here still work, and an unknown ID says nothing about other desktops.
    for (const name of ["link", "set_link_role", "unlink", "change_settings"] as const) {
      const result = await call(name, { ...args[name], threadId: local.idle });
      expect(result.error, result.text).toBe(false);
      expect(await call(name, { ...args[name], threadId: "missing" })).toMatchObject({ error: true, text: expect.not.stringContaining(device) });
    }
  });

for (const path of ["server", "direct"] as const)
  it.each(["ordinary", "assistant"] as const)(`${path}: a %s can save a linked thread's preference alongside privacy without bypassing chat fallback`, async role => {
    const { a, b, call } = await pairedFixture(role, path);
    const { id } = await a.backend.createThread({ projectId: a.project.id, prompt: "linked", workspace: "local" },
      undefined, [], undefined, undefined, { pairedLead: "lead", pairedDevice: b.backend.desktops.state().id });
    const change = { threadId: id, hideFromComputers: true, questions: "dashboard" };
    expect((await call("change_settings", change)).error).toBe(true);
    expect(a.store.isHiddenFromComputers(id)).toBe(false);
    const result = await call("change_settings", { ...change, userRequested: true });
    expect(result.error, result.text).toBe(false);
    expect(JSON.parse(result.text).thread).toMatchObject({ hideFromComputers: true, questions: "ask" });
    expect(a.thread(id)?.questionMode).toBe("dashboard");
    a.backend.setHideFromComputers(id, false);
    expect(a.backend.questionStep(a.thread(id)!)).toBe("dashboard");
  });
