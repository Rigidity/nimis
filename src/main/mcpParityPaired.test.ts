// Linked desktops act as one device for agents (see pairedAgents.ts). Each probe here runs the same
// calls against a thread on the caller's own Mac and one on a paired desktop, and expects the same
// results, errors and effects. Private and Incognito threads are the exception, covered in desktops.test.ts.
import { expect, it, vi } from "vitest";
import { z } from "zod";
import type { Backend } from "./backend";
import type { RunnerHooks } from "./runner";
import type { NimisToolName } from "./mcp";
import { parseForm } from "@shared/elicitation";
import type { Store } from "./db";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { commit, sh, waitFor } from "../test/helpers";
import { setup } from "../test/pairedDesktops";
import { PAIRED_TURN_NEWS } from "@shared/desktop";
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
  return { lead: lead.id, leadHooks: sessions.get(lead.id)!, a, b, call, sides };
}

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
      const approvals = (backend as unknown as { approvals: Map<string, { form?: unknown; request: { threadId: string } }> }).approvals;
      await waitFor(() => [...approvals.values()].some((p) => p.form && p.request.threadId === worker), "form raised");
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
    for (const { backend, store, worker, hooks, sync } of sides) {
      const ids = new Map([[worker, "<worker>"]]);
      const log: unknown[] = [];
      const record = async (name: NimisToolName, args: Record<string, unknown>, threadId = worker) => {
        await sync();
        const result = await call(name, { ...args, threadId });
        log.push([name, args, result]);
        return result.error ? result : JSON.parse(result.text);
      };

      store.appendEvent(worker, { kind: "user", text: "needle question", fromUser: true });
      const long = "word ".repeat(1500) + "needle ending";
      hooks.onEvent({ type: "record", event: { kind: "reply", blocks: [{ type: "text", text: long }] } });
      await waitFor(() => backend.recentMessageEvents(worker, 5).length >= 3, "reply recorded");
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

      // Missing threads and another thread's assistant read as unavailable, wherever they'd be. An
      // assistant lead may read its own history, which only exists locally.
      const unavailable = (name: string) => ({ error: true, text: name === "get_diff"
        ? "Inspection unavailable. Check thread access, Git checkout and diff size (1 MiB limit)." : "Inspection unavailable for this thread or selection." });
      const assistant = store.getAssistantThread() ?? await backend.createAssistant({});
      await sync();
      for (const name of ["get_events", "read_message", "get_diff"] as const) {
        const args = { ...cursors[0], section: "staged", path: "code.ts" };
        await record(name, args, "missing");
        if (assistant.id !== lead) expect(await call(name, { ...args, threadId: assistant.id })).toEqual(unavailable(name));
      }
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

      // Resuming: only after the caller's own pause, and only its own messages unless asked.
      await record("resume_queue", { revision: await revision() });
      expect((await record("interrupt_thread", {}))).toBeDefined();
      // The held session ends its turn as a stopped one, as a real session does once interrupted.
      feedSdk(backend, worker, { type: "result", subtype: "error_during_execution", is_error: true });
      await waitFor(() => backend.getThread(worker)!.status === "idle", "stopped");
      // The user's message is in it.
      expect(await record("resume_queue", { revision: await revision() })).toMatch(/only a queue of your own/);
      expect(await record("resume_queue", { revision: await revision(), userRequested: true })).toMatchObject({ paused: false });
      await waitFor(() => backend.getQueue(worker).items.length < 2, "resumed");
      log.push(["queue", backend.getQueue(worker).items.map((m) => m.text)]);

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
