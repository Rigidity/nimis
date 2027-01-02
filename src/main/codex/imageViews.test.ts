import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { makeBackend, makeProject, makeRepo, waitFor } from "../../test/helpers";
import { FakeCodexServer } from "./fakeServer";
import { CodexRunner } from "./runner";
import { previewLocalImage } from "../localLink";
import { viewedImageSource } from "@shared/localLink";

it("keeps live Codex views only on opt-in, across overwrites, deletion and restart", async () => {
  const server = new FakeCodexServer();
  const t = await makeProject({
    backend: { findAgent: () => "/opt/codex" },
    runner: (th, hooks) => new CodexRunner(th, hooks, () => server, async () => []),
  });
  const { backend, project, repo } = t;
  const other = await backend.addProject(makeRepo(join(t.dir, "other")));
  await backend.updateSettings({ providers: ["claude", "codex"] });
  const { id } = await backend.createThread({ projectId: project.id, prompt: "playtest", workspace: "local", provider: "codex" });
  await waitFor(() => !!server.last("turn/start"), "start");
  const threadId = "codex-thread";
  const turnId = "live";
  server.notify("turn/started", { threadId, turn: { id: turnId } });
  server.notify("item/started", { threadId, turnId, item: { type: "userMessage", clientId: server.last("turn/start")!.clientUserMessageId } });
  const name = "shot #1?%20.png";
  const path = join(repo, name);
  const png = Buffer.from("\x89PNG\r\n\x1a\n", "binary");
  const write = (value: string) => writeFileSync(path, Buffer.concat([png, Buffer.from(value)]));
  const result = (key: string) => backend.getEvents(id).flatMap(({ event }) => event.kind === "tool-results" ? event.results : []).find(r => r.toolId === key);
  const view = async (key: string, viewed = name, turn = turnId, status = "completed") => {
    server.notify("item/completed", { threadId, turnId: turn, item: { id: key, type: "imageView", path: viewed, status } });
    await waitFor(() => !!result(key), key);
    return result(key)!.images?.[0]?.file;
  };

  write("one");
  const first = await previewLocalImage(viewedImageSource(name), "", repo);
  expect(project.saveCodexImages).toBeFalsy();
  expect(await view("before")).toBeUndefined();
  backend.updateProject(other.id, { saveCodexImages: true });
  expect(await view("other")).toBeUndefined();
  backend.updateProject(project.id, { saveCodexImages: true });
  expect(await view("before")).toBeUndefined(); // replay
  expect(await view("late", path, "old")).toBeUndefined();
  expect(await view("failed", path, turnId, "failed")).toBeUndefined();
  const pending = view("cancelled");
  backend.updateProject(project.id, { saveCodexImages: false });
  expect(await pending).toBeUndefined();
  backend.updateProject(project.id, { saveCodexImages: true });
  const saving = view("one");
  // Another tool can finish in the same batch, before the filesystem responds.
  server.notify("item/completed", { threadId, turnId, item: { id: "other-tool", type: "webSearch" } });
  const a = await saving;
  expect(a).toMatch(/^[a-f0-9]{64}\.png$/);
  expect(await view("again", path)).toBe(a);
  expect(() => backend.numberedImage(id, "tool", 1).file).toThrow();
  write("two");
  const second = await previewLocalImage(viewedImageSource(name), "", repo);
  expect(second).not.toEqual(first);
  const b = await view("two", path);
  expect(b).not.toEqual(a);
  backend.updateProject(project.id, { saveCodexImages: false });
  expect(await view("off")).toBeUndefined();
  backend.updateProject(project.id, { saveCodexImages: true });
  writeFileSync(path, Buffer.concat([png, Buffer.alloc(8 * 1024 * 1024)]));
  expect(await view("large")).toBeUndefined();
  writeFileSync(path, "plain text");
  expect(await view("text")).toBeUndefined();
  rmSync(path);
  expect(await view("missing")).toBeUndefined();
  await expect(previewLocalImage(viewedImageSource(name), "", repo)).rejects.toThrow(/missing/);
  server.notify("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
  await waitFor(() => t.statusOf(id) === "idle", "turn end");
  expect(result("before")!.images).toBeUndefined();
  await backend.shutdown();

  const reopened = await makeBackend(t.dir);
  expect(reopened.store.getProject(project.id)?.saveCodexImages).toBe(true);
  expect(reopened.backend.toolImage(id, a!)).toEqual(first);
  expect(reopened.backend.toolImage(id, b!)).toEqual(second);
  expect(reopened.backend.toolImage("another-thread", a!)).toBeNull();
  const saved = reopened.backend.getEvents(id).flatMap(({ event }) => event.kind === "tool-results" ? event.results.flatMap(r => r.images ?? []) : []);
  expect(saved.map(i => i.file)).toEqual([a, a, b]);
  expect(saved.every(i => !i.data)).toBe(true);
  await reopened.backend.deleteThread(id, false);
  expect(existsSync(join(t.dir, "images", id))).toBe(false);
});

it("preserves the final reply, excludes child views and never captures a deferred view on replay", async () => {
  const server = new FakeCodexServer();
  const reads: string[] = [];
  let release!: () => void;
  const t = await makeProject({
    backend: { findAgent: () => "/opt/codex" },
    runner: (th, hooks) => new CodexRunner(th, { ...hooks, readViewedImage: path => {
      reads.push(path);
      if (path !== "main.png") return Promise.resolve({ mediaType: "image/png", data: "AAAA" });
      return new Promise(resolve => { release = () => resolve(null); });
    } }, () => server, async () => []),
  });
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "check", workspace: "local", provider: "codex" });
  await waitFor(() => !!server.last("turn/start"), "start");
  const threadId = "codex-thread";
  const start = (id: string) => server.notify("turn/started", { threadId, turn: { id } });
  const finish = (id: string) => server.notify("turn/completed", { threadId, turn: { id, status: "completed" } });
  const view = (id: string, turnId: string, owner = threadId) => server.notify("item/completed", {
    threadId: owner, turnId, item: { id, type: "imageView", path: id + ".png" },
  });
  t.backend.updateProject(t.project.id, { saveCodexImages: true });
  start("first");
  server.notify("item/started", { threadId, item: { type: "userMessage", clientId: server.last("turn/start")!.clientUserMessageId } });
  server.notify("item/completed", { threadId, turnId: "first", item: {
    id: "launch", type: "subAgentActivity", kind: "started", agentThreadId: "child",
  } });
  view("nested", "first", "child");
  view("main", "first");
  for (let i = 1; i <= 4; i++) view(String(i), "first");
  await new Promise<void>(resolve => setImmediate(resolve));
  t.backend.updateProject(t.project.id, { saveCodexImages: false });
  server.notify("item/completed", { threadId, turnId: "first", item: {
    id: "last", type: "agentMessage", phase: "final_answer", text: "Done",
  } });
  finish("first");
  start("second");
  view("queued", "second");
  finish("second");
  expect(t.results(id)).toHaveLength(0);
  release();
  await waitFor(() => t.results(id).length === 2, "queued turn");
  expect(reads).toEqual(["main.png", "1.png", "2.png", "3.png"]);
  const events = t.backend.getEvents(id);
  const end = events.find(e => e.event.kind === "turn-end")!;
  expect(t.store.finalReply(id, end.seq)).toEqual(events.find(e => e.event.kind === "reply" && e.event.id === "last")!.seq);
  const views = events.flatMap(e => e.event.kind === "tool-results" ? e.event.results.filter(r => r.text === "Viewed the image.") : []);
  expect(views).toHaveLength(7);
  expect(views.every(r => !r.images)).toBe(true);
});

it("never holds a numbered screenshot, tool dispatch or new text stream behind a slow view", async () => {
  const server = new FakeCodexServer({ "turn/start": () => ({ turn: { id: "first" } }) });
  const releases: (() => void)[] = [];
  const t = await makeProject({
    backend: { findAgent: () => "/opt/codex" },
    runner: (th, hooks) => new CodexRunner(th, { ...hooks,
      readViewedImage: () => new Promise(resolve => releases.push(() => resolve(null))),
    }, () => server, async () => []),
  });
  const { backend, project } = t;
  await backend.updateSettings({ providers: ["claude", "codex"] });
  const { id } = await backend.createThread({ projectId: project.id, prompt: "play", workspace: "local", provider: "codex" });
  await waitFor(() => !!server.last("turn/start"), "start");
  await new Promise<void>(resolve => setImmediate(resolve));
  const threadId = "codex-thread", turnId = "first";
  const item = (id: string, type: string, rest = {}, phase = "completed", owner = threadId) =>
    server.notify("item/" + phase, { threadId: owner, turnId, item: { id, type, ...rest } });
  server.notify("turn/started", { threadId, turn: { id: turnId } });
  item("user", "userMessage", { clientId: server.last("turn/start")!.clientUserMessageId }, "started");
  item("wait1", "imageView", { path: "a.png" });
  item("shot", "mcpToolCall", { result: { content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] } });
  expect(backend.numberedImage(id, "tool", 1).file).toMatch(/\.png$/);

  item("launch", "subAgentActivity", { kind: "started", agentThreadId: "child" });
  item("wait2", "imageView", { path: "b.png" });
  const call = { namespace: "nimis", tool: "request_slot", arguments: {} };
  item("slot", "dynamicToolCall", call, "started", "child");
  // Invalid arguments avoid taking a real slot. Dispatch must still see the child tool record.
  await server.request("item/tool/call", { threadId: "child", turnId, callId: "slot", ...call }).answer;
  expect(backend.getEvents(id).some(({ event }) => event.kind === "reply" && event.agent &&
    event.blocks.some(b => b.type === "tool" && b.name.endsWith("request_slot")))).toBe(true);

  item("wait3", "imageView", { path: "c.png" });
  item("old", "agentMessage", { text: "old" });
  item("fresh", "agentMessage", {}, "started");
  server.notify("item/agentMessage/delta", { threadId, turnId, itemId: "fresh", delta: "new" });
  expect(releases).toHaveLength(3);
  releases.forEach(f => f());
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(backend.desktopStream(backend.getThread(id)!).partial).toBe("new");
});

it("stores concurrent copies in view order and lets a stalled read time out", async () => {
  const server = new FakeCodexServer();
  const done = new Map<string, () => void>();
  const t = await makeProject({
    backend: { findAgent: () => "/opt/codex" },
    runner: (th, hooks) => new CodexRunner(th, { ...hooks,
      readViewedImage: path => new Promise(resolve => done.set(path, () =>
        resolve({ mediaType: "image/png", data: Buffer.from(path).toString("base64") }))),
    }, () => server, async () => []),
  });
  const { backend, project } = t;
  await backend.updateSettings({ providers: ["claude", "codex"] });
  backend.updateProject(project.id, { saveCodexImages: true });
  const { id } = await backend.createThread({ projectId: project.id, prompt: "run", workspace: "local", provider: "codex" });
  await waitFor(() => !!server.last("turn/start"), "start");
  const threadId = "codex-thread", turnId = "run";
  server.notify("turn/started", { threadId, turn: { id: turnId } });
  server.notify("item/started", { threadId, turnId, item: { type: "userMessage", clientId: server.last("turn/start")!.clientUserMessageId } });
  for (const path of ["a.png", "b.png", "missing.png"]) {
    server.notify("item/completed", { threadId, turnId, item: { id: path, type: "imageView", path } });
  }
  server.notify("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
  done.get("b.png")!();
  done.get("a.png")!();
  await waitFor(() => t.results(id).length === 1, "timeout and release");
  done.get("missing.png")!();
  await new Promise<void>(resolve => setImmediate(resolve));
  const files = backend.getEvents(id).flatMap(({ event }) => event.kind === "tool-results" ? event.results : []);
  expect(files.map(r => r.toolId)).toEqual(["a.png", "b.png", "missing.png"]);
  expect(files.map(r => r.images?.[0]?.file && backend.toolImage(id, r.images[0].file))).toEqual([
    "data:image/png;base64,YS5wbmc=", "data:image/png;base64,Yi5wbmc=", undefined,
  ]);
});
