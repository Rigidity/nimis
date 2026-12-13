import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { withSenderNote } from "@shared/threadRefs";
import { commit, makeProject, sh, waitFor } from "../test/helpers";
import { nimisMcp, type NimisToolName } from "./mcp";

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

it("only registers read-only inspections and fails closed on missing or private threads and bad bounds", async () => {
  const t = await fixture();
  const assistant = await t.backend.createAssistant({});
  for (const name of ["get_events", "search_thread", "get_queue", "list_tasks", "get_changes", "get_diff"] as const) {
    expect(t.tools.server().tools.find((tool) => tool.name === name)?.readOnly).toBe(true);
    for (const threadId of [assistant.id, "missing"]) {
      const args = { threadId, query: "hi", section: "staged", path: "README.md" };
      expect((await t.tools.call(name, args)).isError).toBe(true);
    }
  }
  for (const input of [{ limit: 0 }, { limit: 26 }, { limit: 1.5 }, { beforeSeq: -1 }, { query: " " }, { query: "x".repeat(129) }]) {
    expect((await t.tools.call("search_thread", { threadId: t.id, query: "hi", ...input })).isError).toBe(true);
  }
  expect((await t.tools.call("get_changes", { threadId: t.id })).isError).toBe(true);
});

it("pages by exclusive sequence and only matches visible text before clipping", async () => {
  const { store, id, call } = await fixture();
  store.appendEvent(id, { kind: "user", text: withSenderNote("handoff", id) });
  expect((await call("get_events")).items[0]).toMatchObject({ from: "thread", text: "handoff" });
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
  expect(queue).toEqual({ paused: false, nextOffset: 1, items: [{ id: "first", editing: false, sending: false, createdAt: 1, attachmentCount: 0 }] });
  expect((await t.call("get_queue", { offset: queue.nextOffset })).items[0].id).toBe("second");
});

it("only returns tracked, eligible worktree stats and bounded hunk coordinates", async () => {
  const t = await fixture("worktree");
  const cwd = t.thread(t.id)!.worktreePath!;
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
  expect(items).toEqual([
    { path: "code.ts", section: "committed", added: 1, removed: 0 },
    { path: "code.ts", section: "staged", added: 1, removed: 1 },
  ]);
  expect(await t.call("get_diff", items[1])).toEqual({
    ...items[1], hunks: [{ oldStart: 1, newStart: 1, added: 1, removed: 1 }], truncated: false,
  });
  for (const path of ["../code.ts", ":(glob)*", ".", ".env", "image.png", "draft", "README.md", cwd]) {
    const result = await t.tools.call("get_diff", { threadId: t.id, section: "staged", path });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("Inspection unavailable for this thread or selection.");
  }
  expect(sh(cwd, "status", "--porcelain")).toBe(before);
  expect(existsSync(join(cwd, "marker"))).toBe(false);
  sh(cwd, "restore", "--staged", "code.ts");
  expect((await t.tools.call("get_diff", { threadId: t.id, ...items[1] })).isError).toBe(true);
});
