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
  const a = await view("one");
  expect(a).toMatch(/^[a-f0-9]{64}\.png$/);
  expect(await view("again", path)).toBe(a);
  expect(() => backend.questionImage(id, "tool", 1)).toThrow();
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
