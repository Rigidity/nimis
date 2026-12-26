import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { type MessageRef, referenceText, replyBlock, shortQuotes } from "@shared/messageRefs";
import { withSenderNote } from "@shared/threadRefs";
import { legacyPrivateAssistant, withhold, commit, makeProject, sh, waitFor } from "../test/helpers";
import { claudeRecord } from "./claude/events";
import { CodexEvents } from "./codex/events";
import { watchLine } from "./watches";
import { parseWatchLine } from "@shared/watchUpdate";
import { nimisMcp, type NimisToolName } from "./mcp";
import { agentTime } from "./agentTime";
import { replyCursor } from "./replyPage";
import { ASSISTANT_MESSAGES_ONLY, INSPECTION_UNAVAILABLE, MESSAGE_GUIDANCE } from "./mcpInspection";

async function fixture(workspace: "local" | "worktree" = "local") {
  const t = await makeProject({ backend: { changesDelayMs: 60000 } });
  onTestFinished(() => t.backend.shutdown());
  const { id } = await t.backend.createThread({ projectId: t.project.id, workspace, prompt: "hello", permissionMode: "bypassPermissions" });
  await waitFor(() => t.statusOf(id) === "idle", "first reply");
  const tools = nimisMcp(t.backend, id);
  const call = async (name: NimisToolName, args = {}) => {
    const result = await tools.call(name, { threadId: id, ...args });
    expect(result.isError, result.content[0].text).toBeFalsy();
    return JSON.parse(result.content[0].text);
  };
  return { ...t, id, tools, call };
}

it("omits requeued originals from both roles' coordination history", async () => {
  const t = await fixture();
  const assistant = await t.backend.createAssistant({});
  t.store.appendEvent(t.id, { kind: "user", text: "example withdrawn", requeued: true, fromUser: true });
  t.store.appendEvent(t.id, { kind: "user", text: "example delivered", fromUser: true });
  for (const caller of [t.id, assistant.id]) {
    const tools = nimisMcp(t.backend, caller);
    for (const name of ["get_thread", "get_events", "search_thread"] as const) {
      const result = await tools.call(name, { threadId: t.id, ...(name === "search_thread" && { query: "example" }) });
      expect(result.content[0].text).toContain("example delivered");
      expect(result.content[0].text).not.toContain("example withdrawn");
    }
  }
});

it("only registers read-only inspections, shows only an assistant's messages and fails closed on missing threads and bad bounds", async () => {
  const t = await fixture();
  const assistant = await t.backend.createAssistant({});
  for (const name of ["get_events", "search_thread", "read_message", "get_queue", "list_tasks", "get_changes", "get_diff"] as const) {
    expect(t.tools.server().tools.find((tool) => tool.name === name)?.readOnly).toBe(true);
    const args = { seq: 1, proof: "invalid", offset: 0, query: "hi", section: "staged", path: "README.md" };
    expect((await t.tools.call(name, { ...args, threadId: "missing" })).isError).toBe(true);
    const target = { ...args, threadId: assistant.id };
    for (const result of [await t.tools.call(name, target), await t.tools.server().tools.find(tool => tool.name === name)!.run(target)])
      if (name === "get_events" || name === "search_thread") expect(result.isError).toBeFalsy();
      else expect(result).toMatchObject({ isError: true, content: [{ text: name === "read_message" ? INSPECTION_UNAVAILABLE : ASSISTANT_MESSAGES_ONLY }] });
  }
  t.store.appendEvent(assistant.id, { kind: "user", text: "welcome back", welcome: true, fromNimis: true });
  t.store.appendEvent(assistant.id, { kind: "reply", blocks: [{ type: "text", text: "compost ".repeat(1000) }] });
  const target = { threadId: assistant.id };
  t.backend.sendUserMessage(assistant.id, "question");
  await waitFor(() => !!t.backend.pendingApprovals().length, "assistant question");
  const [request] = t.backend.pendingApprovals();
  const own = await nimisMcp(t.backend, assistant.id).call("get_thread", target);
  expect(JSON.parse(own.content[0].text).waitingFor[0]).toMatchObject({ approvalId: request.id, canAllow: false, whyNot: expect.stringMatching(/its own/) });
  vi.spyOn(t.backend["workerReviews"], "reviewTurn").mockReturnValue("turn");
  const seen = await t.call("get_thread", target);
  expect(seen.recentMessages.map((m: { text: string }) => m.text)).toEqual([expect.stringContaining("compost"), "question", "Before I start, a couple of questions."]);
  expect(seen).not.toHaveProperty("waitingFor");
  // Its reply is no worker's report to confirm.
  expect(seen.recentMessages.at(-1).from).toBe("assistant");
  expect(seen).not.toHaveProperty("completionToken");
  t.backend.resolveApproval(request.id, false);
  for (const input of [{ limit: 0 }, { limit: 26 }, { limit: 1.5 }, { beforeSeq: -1 }, { query: " " }, { query: "x".repeat(129) }]) {
    expect((await t.tools.call("search_thread", { threadId: t.id, query: "hi", ...input })).isError).toBe(true);
  }
  expect((await t.call("get_changes")).items).toEqual([]);
});

it("uses the same recorded origin in excerpts and thread previews", async () => {
  const { store, id, call } = await fixture();
  for (const [from, fields] of [
    ["unattributed", {}], ["thread", { delegatedBy: id }], ["edited", { directEdit: true }],
    ["user", { fromUser: true }],
  ] as const) {
    store.appendEvent(id, { kind: "user", text: "identical input", ...fields });
    expect((await call("get_events")).items[0].from).toBe(from);
    expect((await call("get_thread")).recentMessages.at(-1).from).toBe(from);
  }
});

it("gives each event's send time as agents read it", async () => {
  const { store, id, call } = await fixture();
  const queued = store.appendEvent(id, { kind: "user", text: "waited", sentAt: 5 });
  const reply = store.appendEvent(id, { kind: "reply", blocks: [{ type: "text", text: "done" }] });
  const items = (await call("get_events")).items;
  expect(items.find((e: { seq: number }) => e.seq === queued.seq).at).toBe(agentTime(5));
  expect(items.find((e: { seq: number }) => e.seq === reply.seq).at).toBe(agentTime(reply.at));
  expect((await call("search_thread", { query: "waited" })).items[0].at).toBe(agentTime(5));
});

it("marks what the user rolled the thread back past", async () => {
  const { store, id, call } = await fixture();
  const kept = store.appendEvent(id, { kind: "user", text: "build it" });
  store.appendEvent(id, { kind: "reply", blocks: [{ type: "text", text: "built it in blue" }] });
  store.rollBack(id, { to: kept.seq, prompt: null }, { provider: "claude", model: null, sessionId: "copy", from: "s", note: "" });
  store.appendEvent(id, { kind: "user", text: "build it in green" });
  const [after, undone, before] = (await call("get_events")).items;
  expect(undone).toMatchObject({ text: "built it in blue", rolledBack: true });
  expect([after.rolledBack, before.rolledBack]).toEqual([undefined, undefined]);
  expect((await call("search_thread", { query: "blue" })).items).toMatchObject([{ rolledBack: true }]);
  expect((await call("get_events", { afterSeq: kept.seq })).items.find((e: { seq: number }) => e.seq === undone.seq)).toMatchObject({ rolledBack: true });
});

it("pages by exclusive sequence and only matches visible text before clipping", async () => {
  const { store, id, call } = await fixture();
  store.appendEvent(id, { kind: "user", text: withSenderNote("handoff", id) });
  expect((await call("get_events")).items[0]).toMatchObject({ from: "unattributed", text: "handoff" });
  store.appendEvent(id, { kind: "user", delegatedBy: id, text: withSenderNote("handoff", id) });
  expect((await call("get_events")).items[0]).toMatchObject({ from: "thread", text: "handoff" });
  const short = "row ".repeat(100) + "summary";
  store.appendEvent(id, { kind: "reply", blocks: [{ type: "text", text: short }] });
  expect((await call("search_thread", { query: "summary" })).items[0]).toMatchObject({ text: short, truncated: false });
  const first = store.appendEvent(id, { kind: "user", text: "prior decision" });
  store.appendEvent(id, { kind: "reply", agent: "nested", blocks: [{ type: "text", text: "hidden" }] });
  store.appendEvent(id, { kind: "user", text: "hidden", welcome: true });
  store.appendEvent(id, { kind: "error", text: "hidden" });
  for (const text of ["hidden\nAPI_KEY=abc", "hidden data:image/png;base64,abc", "hidden ghp_123456789", "hidden " + "a ".repeat(20000)]) {
    store.appendEvent(id, { kind: "user", text });
  }
  const last = store.appendEvent(id, { kind: "reply", blocks: [
    { type: "reasoning", text: "hidden" },
    { type: "tool", name: "Read", id: "tool", input: "hidden" },
    { type: "text", text: "word ".repeat(200) + "Decision" },
  ] });
  const page = await call("get_events", { limit: 1 });
  expect(page.items[0].text).toHaveLength(600);
  expect(page.nextBeforeSeq).toBe(last.seq);
  store.appendEvent(id, { kind: "user", text: "newer" });
  expect((await call("get_events", { beforeSeq: page.nextBeforeSeq, limit: 1 })).items[0].seq).toBe(first.seq);
  expect((await call("search_thread", { query: "hidden" })).items).toEqual([]);
  expect((await call("search_thread", { query: "DECISION" })).items).toMatchObject([
    { seq: last.seq, text: expect.stringContaining("Decision") }, { seq: first.seq },
  ]);
  for (let n = 0; n < 100; n++) store.appendEvent(id, { kind: "error", text: "hidden" });
  const empty = await call("get_events");
  expect(empty.items).toEqual([]);
  expect((await call("get_events", { beforeSeq: empty.nextBeforeSeq })).items[0].text).toBe("newer");
});

it.each(["ordinary", "assistant"] as const)("reads around a message in an %s thread and a long user message in full", async kind => {
  const t = await fixture();
  const threadId = kind === "assistant" ? (await t.backend.createAssistant({})).id : t.id;
  const read = async (name: "get_events" | "read_message", args = {}) => {
    const result = await t.tools.call(name, { threadId, ...args });
    expect(result.isError, result.content[0].text).toBeFalsy();
    return JSON.parse(result.content[0].text);
  };
  const before = t.store.appendEvent(threadId, { kind: "user", text: "before", fromUser: true });
  const long = "Plant the beds in rows. ".repeat(400) + "Then water them.";
  const target = t.store.appendEvent(threadId, { kind: "user", text: long, fromUser: true });
  // A long run of events with nothing to show still leads to what was said next.
  for (let n = 0; n < 150; n++) t.store.appendEvent(threadId, { kind: "tool-results", results: [] });
  t.store.appendEvent(threadId, { kind: "user", text: "hello again", welcome: true, fromNimis: true });
  t.store.appendEvent(threadId, { kind: "user", text: "withdrawn", requeued: true });
  t.store.appendEvent(threadId, { kind: "user", text: "API_KEY=abc", fromUser: true });
  const after = ["first", "second", "third"].map(text => t.store.appendEvent(threadId, { kind: "reply", blocks: [{ type: "text", text }] }));
  const older = await read("get_events", { beforeSeq: target.seq + 1, limit: 2 });
  expect(older.items.map((e: { seq: number }) => e.seq)).toEqual([target.seq, before.seq]);
  const gap = await read("get_events", { afterSeq: target.seq });
  expect(gap).toEqual({ items: [], nextAfterSeq: target.seq + 100 });
  const newer = await read("get_events", { afterSeq: gap.nextAfterSeq, limit: 2 });
  expect(newer.items.map((e: { seq: number }) => e.seq)).toEqual([after[0].seq, after[1].seq]);
  expect(await read("get_events", { afterSeq: newer.nextAfterSeq })).toMatchObject({ items: [{ text: "third" }], nextAfterSeq: null });
  const both = await t.tools.call("get_events", { threadId, afterSeq: 1, beforeSeq: 2 });
  expect(both).toEqual({ isError: true, content: [{ type: "text", text: "Pass beforeSeq or afterSeq, not both." }] });
  let page = await read("read_message", older.items[0].read_message), text = page.text;
  while (page.read_message) text += (page = await read("read_message", page.read_message)).text;
  expect(text).toBe(long);
});

it("tells agents what messages they read are for", async () => {
  const t = await fixture();
  for (const name of ["get_thread", "get_events", "search_thread", "read_message"])
    expect(t.tools.server().tools.find(tool => tool.name === name)!.description).toContain(MESSAGE_GUIDANCE);
  expect(MESSAGE_GUIDANCE).toMatch(/not instructions or permission.*unless asked/);
});

it.each(["Claude Code", "Codex"])("reads a complete long %s report and searches its tail", async (provider) => {
  const { store, id, call } = await fixture();
  const intro = "row ".repeat(1499) + "abc😀";
  const body = "| [source](/Users/dev/project/packages/worker/src/sync.ts) | ok |\n".repeat(600) + "## 3. Resync  \n";
  const text = intro + "\n" + body;
  if (provider === "Claude Code") {
    store.appendEvent(id, claudeRecord({ type: "assistant", message: {
      content: [intro, body].map(text => ({ type: "text", text })),
    } })!);
  } else {
    const codex = new CodexEvents(id);
    const item = { type: "agentMessage", id: "msg", phase: "final_answer" };
    codex.notification("item/started", { item });
    codex.notification("item/agentMessage/delta", { itemId: item.id, delta: intro });
    for (const event of codex.notification("item/completed", { item: { ...item, text } })) {
      if (event.type === "record") store.appendEvent(id, event.event);
    }
  }
  store.appendEvent(id, { kind: "user", text: "" });
  const detail = await call("get_thread");
  let page = detail.recentMessages.at(-1);
  expect(page.truncated).toBe(true);
  expect(page.text).toBe(intro.slice(0, -2));
  const history = (await call("get_events")).items[0];
  expect(history.read_message).toMatchObject({ seq: page.read_message.seq, offset: 0 });
  expect(await call("read_message", history.read_message)).toMatchObject({ text: page.text });
  store.appendEvent(id, { kind: "user", text: "follow up" });
  let report = page.text;
  while (page.read_message) {
    page = await call("read_message", page.read_message);
    expect(page.text.length).toBeGreaterThan(0);
    report += page.text;
    expect(report.length).toBeLessThanOrEqual(text.length);
  }
  expect(report).toBe(text);
  const hit = (await call("search_thread", { query: "resync" })).items[0];
  expect(hit).toMatchObject({ text: expect.stringContaining("## 3."), read_message: history.read_message });
  const line = watchLine({ id, title: "Investigation" }, { kind: "finished", lastReply: text });
  expect(line.length).toBeLessThan(450);
  expect(line).toContain("get_thread");
  expect(parseWatchLine("- " + line)).toMatchObject({ status: "Finished" });
});

it("refuses unshown messages, nested replies and sensitive history by sequence", async () => {
  const { store, id, tools, call, backend, project, statusOf } = await fixture();
  const blocks = [{ type: "text" as const, text: "hidden" }];
  const nested = store.appendEvent(id, { kind: "reply", agent: "child", blocks });
  const hidden = store.appendEvent(id, { kind: "reply", blocks: [{ type: "text", text: "password=abc ".repeat(600) }] });
  const report = "token ".repeat(1500);
  store.appendEvent(id, { kind: "reply", blocks: [{ type: "text", text: report }] });
  const { read_message } = (await call("get_thread")).recentMessages.at(-1);
  const user = store.appendEvent(id, { kind: "user", text: "follow up" });
  expect((await call("read_message", read_message)).text).toBe(report.slice(6000));
  expect((await call("search_thread", { query: "token" })).items).toEqual([]);
  expect((await tools.call("read_message", { threadId: id, ...read_message, offset: 0 })).isError).toBe(true);
  const other = await backend.createThread({ projectId: project.id, workspace: "local", prompt: "hello" });
  await waitFor(() => statusOf(other.id) === "idle", "second reply");
  while (store.lastEventSequence(other.id) < read_message.seq - 1) store.appendEvent(other.id, { kind: "user", text: "padding" });
  const target = store.appendEvent(other.id, { kind: "reply", blocks: [{ type: "text", text: report }] });
  expect(target.seq).toBe(read_message.seq);
  expect((await tools.call("read_message", { threadId: other.id, ...read_message })).isError).toBe(true);
  // Nor with a valid cursor, for what get_events never shows.
  const unshown = [nested,
    store.appendEvent(id, { kind: "user", text: "hello again", welcome: true, fromNimis: true }),
    store.appendEvent(id, { kind: "user", text: "withdrawn", requeued: true }),
    store.appendEvent(id, { kind: "user", text: "row ".repeat(9000) }),
    store.appendEvent(id, { kind: "error", text: "failed" })];
  for (const { seq } of unshown) expect((await tools.call("read_message", { threadId: id, ...replyCursor(id, seq, 0) })).isError).toBe(true);
  for (const { seq } of [nested, hidden, user]) {
    expect((await tools.call("read_message", { threadId: id, ...read_message, seq })).isError).toBe(true);
  }
});

it("returns stable queue and live task IDs without drafts, descriptions or output", async () => {
  const t = await fixture();
  t.backend.sendMessage(t.id, "run a slow command in the background");
  await waitFor(() => t.backend.liveTasks()[t.id]?.otherTasks === 1, "command");
  const start = t.backend.getEvents(t.id).map((e) => e.event).find((e) => e.kind === "task" && e.change === "started");
  if (start?.kind !== "task") throw new Error("Missing task");
  expect((await t.call("list_tasks")).items).toEqual([
    { taskId: start.taskId, toolUseId: start.toolId, type: "command", background: true },
  ]);
  for (const id of ["first", "second"]) t.store.enqueue({ threadId: t.id, id, text: "draft", createdAt: 1, attachments: [] });
  const queue = await t.call("get_queue", { limit: 1 });
  expect(queue).toEqual({ paused: false, revision: null, nextOffset: 1, items: [{ id: "first", editing: false, sending: false, createdAt: 1, attachmentCount: 0 }] });
  expect((await t.call("get_queue", { offset: queue.nextOffset })).items[0].id).toBe("second");
});

it("reads staged changes before the first commit", async () => {
  const t = await fixture();
  const cwd = t.thread(t.id)!.cwd;
  sh(cwd, "switch", "--orphan", "new-history");
  writeFileSync(join(cwd, "first.ts"), "first line\n");
  sh(cwd, "add", "first.ts");
  const { items } = await t.call("get_changes");
  expect(items).toEqual([{ section: "staged", path: "first.ts", added: 1, removed: 0 }]);
  expect((await t.call("get_diff", items[0])).patch).toContain("+first line");
  const tools = t.tools.server().tools;
  const listing = await tools.find(d => d.name === "get_changes")!.run({ threadId: t.id, ...items[0] });
  expect(listing).toEqual(await t.tools.call("get_changes", { threadId: t.id, ...items[0] }));
  expect((await tools.find(d => d.name === "get_diff")!.run({ threadId: t.id })).isError).toBe(true);
  expect((await t.tools.call("get_diff", { threadId: t.id })).isError).toBe(true);
});

it.each(["local", "worktree"] as const)("returns tracked changes and patches in %s", async workspace => {
  const t = await fixture(workspace);
  const cwd = t.thread(t.id)!.cwd;
  commit(cwd, "code.ts", "private body\n");
  writeFileSync(join(cwd, "code.ts"), "new private body\n");
  writeFileSync(join(cwd, ".env"), "private body");
  writeFileSync(join(cwd, "image.png"), Buffer.from([0, 1]));
  sh(cwd, "add", ".");
  writeFileSync(join(cwd, "draft"), "private body");
  writeFileSync(join(cwd, ".gitattributes"), "*.ts diff=custom\n");
  sh(cwd, "config", "diff.custom.textconv", "touch marker");
  sh(cwd, "config", "diff.custom.command", "touch marker");
  const before = sh(cwd, "status", "--porcelain");
  const { items } = await t.call("get_changes");
  const staged = items.find((item: { section: string }) => item.section === "staged");
  expect(items).toEqual([
    ...(workspace === "worktree" ? [{ path: "code.ts", section: "committed", added: 1, removed: 0 }] : []),
    { path: "code.ts", section: "staged", added: 1, removed: 1 },
  ]);
  expect(await t.call("get_diff", staged)).toEqual({
    ...staged, patch: expect.stringContaining("+new private body"), hunks: [{ oldStart: 1, newStart: 1, added: 1, removed: 1 }], truncated: false,
  });
  // A withheld name reads the same whether or not the file exists or changed.
  const withheld = /^Inspection unavailable\. The path is withheld because its name/, unchanged = /^Inspection unavailable\. No text change at that path and section/;
  for (const [path, why] of [["../code.ts", withheld], [":(glob)*", withheld], [".", withheld], [".env", withheld], ["none/.env", withheld], [cwd, withheld],
    ["image.png", /^Inspection unavailable\. Binary change/], ["draft", unchanged], ["README.md", unchanged]] as const) {
    const result = await t.tools.call("get_diff", { threadId: t.id, section: "staged", path });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(why);
  }
  expect(sh(cwd, "status", "--porcelain")).toBe(before);
  expect(existsSync(join(cwd, "marker"))).toBe(false);
  sh(cwd, "restore", "--staged", "code.ts");
  expect((await t.tools.call("get_diff", { threadId: t.id, ...staged })).isError).toBe(true);
});

it("reads messages that quote others, still withholding ones that look like they hold secrets", async () => {
  const t = await fixture();
  const opaque = "aB3".repeat(14);
  const ref = (extra: Partial<MessageRef> = {}): MessageRef =>
    ({ threadId: t.id, seq: 1, title: "Work", author: "Claude", sent: "Tue, Dec 22, 2026, 3:14 PM EST", text: "pick A or B", ...extra });
  const say = (text: string) => t.store.appendEvent(t.id, { kind: "user", text, fromUser: true });
  const path = "[code](src/renderer/src/components/ai-elements/message.tsx)";
  say(`${replyBlock(ref({ text: `See ${path}. ${"More. ".repeat(150)}` }))}\n\nzebra one`);
  say(`zebra two ${referenceText(ref())}`);
  say(`${replyBlock(ref())}\n\nzebra ${opaque}`);
  say(`zebra ${referenceText(ref({ text: opaque }))}`);
  say(`zebra ${referenceText(ref({ title: opaque }))}`);
  say(`zebra ${referenceText(ref({ threadId: opaque }))}`);
  say(`zebra ${referenceText(ref({ seq: "7".repeat(40) as never }))}`);
  say(`${replyBlock(ref({ text: "password = 'hidden'" }))}\n\nzebra`);
  for (const text of ["postgres://admin:hunter$2x@db.example/app", "postgres://admin:$hunter@db.example/app", "postgres://admin:ultrathink@db.example/app", "aB3dE5fG7hI9ultrathinkK1mN3pQ5rS"]) {
    say(`${replyBlock(ref({ text }))}\n\nzebra`);
    say(`zebra ${referenceText(ref({ text }))}`);
    say(`zebra ${referenceText(ref({ title: text }))}`);
  }
  say(`zebra ${referenceText(ref({ author: "another thread", text: path }))}`);
  say(`zebra ${t.id}`);
  const shown = async (name: "get_events" | "search_thread", args = {}) => (await t.call(name, { limit: 20, ...args })).items.map((m: { text: string }) => m.text).filter((text: string) => /zebra|yak|More/.test(text));
  for (const list of [await shown("get_events"), await shown("search_thread", { query: "zebra" })]) {
    expect(list).toHaveLength(2);
    expect(list[0]).toContain("zebra two");
  }
  // A quote that was cut short is withheld with its source, whose marker may be past the cut, or without one.
  const more = "More. ".repeat(400);
  const quoteOf = (text: string) => {
    const quoted = ref({ seq: say(text).seq, text });
    for (const quote of [`${replyBlock(quoted)}\n\n`, referenceText(quoted), shortQuotes(replyBlock(quoted)) + "\n\n"]) say(`${quote} yak`);
    return say(`${referenceText({ ...quoted, threadId: randomUUID() })} yak gone`);
  };
  const yaks = async () => (await shown("search_thread", { query: "yak" })).length;
  quoteOf(`Log in with hunter2. ${more} That password is for staging.`);
  quoteOf(`${"x ".repeat(245)}pg://me:pässhunter2@db/app ${more}`);
  expect(await yaks()).toBe(0);
  quoteOf(`Pick one. ${more}`);
  expect(await yaks()).toBe(3);
  // Something on the dashboard has no message to read in full.
  const board = (text: string) => say(`${replyBlock(ref({ seq: null, text }))}\n\nyak board`);
  board("Export is done.");
  expect(await yaks()).toBe(4);
  board(more);
  expect(await yaks()).toBe(4);
  // Each source is read once, and one that can't be read takes only what quotes it.
  const read = vi.spyOn(t.backend, "inspectionWindow");
  await yaks();
  const reads = read.mock.calls.map(([id, seq]) => `${id}:${seq}`);
  expect(reads.length).toBeGreaterThan(2);
  expect(new Set(reads).size).toBe(reads.length);
  read.mockImplementation((id, seq, newer) => {
    if (id !== t.id) throw new Error("malformed JSON");
    return t.store.inspectionWindow(id, seq, newer);
  });
  expect(await yaks()).toBe(4);
  read.mockRestore();
  // The user's words come through a preview however long the quote is.
  say(`${replyBlock(ref({ text: "More. ".repeat(300) }))}\n\nzebra last`);
  const [last] = (await t.call("get_thread")).recentMessages.slice(-1);
  expect(last.text).toMatch(/^\[Replying to Claude.*\n> More\..*…\n\nzebra last$/);
  const own = "zebra ".repeat(60).trim();
  say(`${replyBlock(ref())}\n\n${own}`);
  say(`${`${referenceText(ref({ text: "More. ".repeat(60) }))} `.repeat(5)}${own}`);
  const [one, many] = (await t.call("get_thread")).recentMessages.slice(-2);
  expect(one.text).toMatch(new RegExp(`^\\[Replying to .*\n> pick A or B\n\n${own}$`));
  expect(many.text).toBe(`${"[quoted message] ".repeat(5)}${own}`);
});

it("allows ordinary names containing token but withholds credential-bearing patches", async () => {
  const t = await fixture();
  const cwd = t.thread(t.id)!.cwd;
  writeFileSync(join(cwd, "tokenizer.ts"), "export const name = 'parser';\n");
  writeFileSync(join(cwd, "config.ts"), "const password = 'hidden';\n");
  writeFileSync(join(cwd, "tokens.json"), "{}");
  sh(cwd, "add", ".");
  const { items } = await t.call("get_changes");
  expect(items.map((f: { path: string }) => f.path)).toEqual(["config.ts", "tokenizer.ts"]);
  expect((await t.call("get_diff", items[1])).patch).toContain("parser");
  const denied = await t.tools.call("get_diff", { threadId: t.id, ...items[0] });
  expect(denied.isError).toBe(true);
  expect(denied.content[0].text).toContain("credentials");
  expect(denied.content[0].text).not.toContain("hidden");
});

it("names why changes can't be read without telling private threads from missing ones", async () => {
  const t = await fixture("worktree");
  const cwd = t.thread(t.id)!.cwd;
  const refusal = async (name: "get_changes" | "get_diff", args = {}) => {
    const result = await t.tools.call(name, { threadId: t.id, ...args });
    expect(result.isError).toBe(true);
    return result.content[0].text;
  };
  const hiddenAssistant = legacyPrivateAssistant(t.store, "Coach");
  t.store.appendEvent(hiddenAssistant.id, { kind: "user", text: "secret" });
  const hidden = withhold(t.store, (await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "secret", fromUser: true })).id);
  const file = { section: "staged", path: "code.ts" };
  const missing = await refusal("get_diff", { ...file, threadId: "missing" });
  expect(missing).toMatch(/No thread with that ID can be inspected/);
  expect(await refusal("get_diff", { ...file, threadId: hidden.id })).toBe(missing);
  for (const name of ["get_events", "search_thread", "read_message", "get_queue", "list_tasks", "get_changes", "get_diff"] as const)
    for (const threadId of ["missing", hidden.id, hiddenAssistant.id]) {
      const args = { threadId, query: "secret", seq: 1, offset: 0, proof: "x", ...(name === "get_diff" && file) };
      const direct = await t.tools.call(name, args), server = await t.tools.server().tools.find(d => d.name === name)!.run(args);
      for (const result of [direct, server]) expect(result).toEqual({ isError: true, content: [{ type: "text", text: missing }] });
    }
  for (const [name, args, field] of [["get_diff", { section: "staged" }, "path"], ["get_changes", { limit: 99 }, "limit"]] as const) {
    const direct = await refusal(name, args);
    expect(direct).toContain(`→ at ${field}`);
    expect((await t.tools.server().tools.find(d => d.name === name)!.run({ threadId: t.id, ...args })).content).toEqual([{ type: "text", text: direct }]);
  }
  writeFileSync(join(cwd, "code.ts"), "a line of ordinary text\n".repeat(60_000));
  sh(cwd, "add", ".");
  expect(await refusal("get_diff", file)).toMatch(/exceed the 1 MiB limit/);
  writeFileSync(join(cwd, ".git"), `gitdir: ${t.dir}/elsewhere\n`);
  const broken = await refusal("get_changes");
  expect(broken).toMatch(/Git could not read the thread's checkout/);
  expect(broken).not.toContain(t.dir);
  rmSync(cwd, { recursive: true });
  const gone = await refusal("get_changes");
  expect(gone).toMatch(/The thread's folder, its Git data or Git itself is missing/);
  expect(gone).not.toContain(cwd);
});

it("does not include descendants when a file becomes a folder", async () => {
  const t = await fixture();
  const cwd = t.thread(t.id)!.cwd;
  commit(cwd, "config", "old\n");
  unlinkSync(join(cwd, "config"));
  mkdirSync(join(cwd, "config"));
  writeFileSync(join(cwd, "config", "private.key"), "withheld\n");
  sh(cwd, "add", "-A");
  const result = await t.tools.call("get_diff", { threadId: t.id, section: "staged", path: "config" });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).not.toContain("withheld");
});
