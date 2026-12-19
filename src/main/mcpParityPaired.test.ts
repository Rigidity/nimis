// Linked desktops act as one device for agents (see pairedAgents.ts). Each probe here runs the same
// calls against a thread on the caller's own Mac and one on a paired desktop, and expects the same
// results, errors and effects. Private and Incognito threads are the exception, covered in desktops.test.ts.
import { expect, it } from "vitest";
import { z } from "zod";
import type { Backend } from "./backend";
import type { RunnerHooks } from "./runner";
import type { NimisToolName } from "./mcp";
import { parseForm } from "@shared/elicitation";
import type { Store } from "./db";
import { waitFor } from "../test/helpers";
import { setup } from "../test/pairedDesktops";

type Side = { name: "local" | "paired"; backend: Backend; store: Store; worker: string; hooks: RunnerHooks; sync: () => Promise<void> };
type Call = (name: NimisToolName, args: Record<string, unknown>) => Promise<{ error: boolean; text: string }>;

async function pairedFixture(role: "ordinary" | "assistant", path: "server" | "direct") {
  const { a, b, x, sessions, remote, hold } = await setup();
  const lead = role === "assistant"
    ? await a.backend.createAssistant({ permissionMode: "default" })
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
  // The paired desktop's directory is how the lead finds its threads.
  const sync = () => x.poll();
  await sync();
  const sides: Side[] = [
    { name: "local", backend: a.backend, store: a.store, worker: local.id, hooks: sessions.get(local.id)!, sync: async () => {} },
    { name: "paired", backend: b.backend, store: b.store, worker: paired.id, hooks: remote.get(paired.id)!, sync },
  ];
  return { lead: lead.id, a, b, call, sides };
}

/** Replaces ids that differ between the two sides with stable names. */
function normalize(value: unknown, ids: Map<string, string>) {
  let text = JSON.stringify(value);
  for (const [id, name] of ids) text = text.split(id).join(name);
  return JSON.parse(text);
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
      backend.cancelAssistantSettings(proposal);
      await proposing;

      const plain = await raise("Bash", { command: "ls" });
      const rule = await raise("Bash", { command: "git push" }, "rule");
      const sandbox = await raise("Bash", { command: "cat ~/.ssh/config" }, true);
      // Not watching: nothing can be answered, and answering agrees.
      for (const item of await waiting()) expect(item).toMatchObject({ canAllow: false, whyNot: expect.stringMatching(/needs-input/) });
      expect(await record("answer_approval", { approvalId: plain.id, allow: true })).toMatchObject({ error: true });
      expect(await record("answer_approval", { approvalId: "missing", allow: true })).toMatchObject({ error: true, text: expect.stringMatching(/no approval/) });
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
      a.store.updateThread(lead, { permissionMode: "default" });
      store.updateThread(worker, { permissionMode: "default" });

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
