import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isOrdinary, localEvent } from "@shared/privacy";
import { makeProject, sh, tempDir } from "../test/helpers";
import { MIGRATIONS, Store } from "./db";
import { nimisMcp } from "./mcp";
import { PairedThreads } from "./pairedThreads";

const secret = "sentinelBlueHeron490";
const row = {
  id: "ordinary", projectId: "p", title: "public", titleSource: "user", titledAtTurn: 0, status: "idle", workspace: "local", cwd: "/tmp",
  worktreePath: null, branch: null, sessionId: null, provider: "claude", model: null, permissionMode: "default", effort: "medium",
  costUsd: 0, error: null, createdAt: 0, updatedAt: 0,
} as const;

describe("local-only conversations", () => {
  it("upgrades ordinary history and preserves local visibility across rotation and restart", () => {
    const file = join(tempDir(), "db");
    const old = new Store(file, MIGRATIONS.slice(0, MIGRATIONS.findIndex(m => m.includes("ADD COLUMN privacy"))));
    old.insertProject({ id: "p", name: "p", path: "/p", setupScript: "", createdAt: 0 });
    old.insertThread(row);
    old["db"].close();
    const store = new Store(file);
    expect(isOrdinary(store.getThread(row.id)!)).toBe(true);
    expect(() => store.insertThread({ ...row, id: "invalid", assistant: true, privacy: "private" })).toThrow(/assistant home/);
    expect(store.getProject("p")).toBeDefined();
    const home = store.insertProject({ id: "home", name: secret, path: "/home", assistant: true, setupScript: "", createdAt: 0 });
    const t = store.insertThread({ ...row, projectId: "home", assistant: true, id: "hidden", title: secret, privacy: "private", sessionId: "s" });
    const { seq } = store.appendEvent(t.id, { kind: "user", text: secret });
    expect(store.rotateAssistant(t.id, "s", seq, secret)).toBe(true);
    store["db"].close();
    const next = new Store(file);
    expect(next.getLocalThread(t.id)).toMatchObject({ privacy: "private", title: secret });
    expect(next.continuity(t.id)?.summary).toBe(secret);
    next.reorderThreads("home", []);
    next.reorderProjects(["home", "p"]);
    expect(next.getLocalThread(t.id)?.position).toBe(t.position);
    expect(next["db"].prepare("SELECT position FROM projects WHERE id = 'home'").get()?.position).toBe(home.position);
    expect(next.getAssistantThread()).toBeUndefined();
    expect(next.getThread(t.id)).toBeUndefined();
    expect(next.listProjects().map(p => p.id)).toEqual(["p"]);
    expect(next.listThreads().map(t => t.id)).toEqual([row.id]);
    next.saveLink({ id: "link", threadId: t.id, kind: "jira", ref: "HIDDEN-10", role: "implementing", source: "user",
      title: secret, url: null, state: null, pr: null, dismissed: false, createdAt: 1, updatedAt: 1 });
    expect(next.jiraProjects().size).toBe(0);
    expect(next.fillJiraUrls("https://example.com")).toEqual([]);
    expect(next.linksForThreads([t.id])).toEqual([]);
    expect(next.search(secret)).toEqual([]);
    next.appendEvent(row.id, { kind: "user", text: "sharedword" });
    for (let i = 0; i < 500; i++) next.appendEvent(t.id, { kind: "user", text: "sharedword" });
    expect(next.search("sharedword").map(r => r.threadId)).toEqual([row.id]);
    expect(next["db"].prepare("SELECT thread_id FROM message_text").all()).toEqual([{ thread_id: row.id }]);
    expect(() => next.deleteProject("home")).toThrow();
    expect(() => next.insertThread({ ...row, id: "child", parentId: t.id })).toThrow();
    expect(() => next.setWatch(row.id, t.id, ["finished"], 0)).toThrow();
    expect(() => next.updateThread(t.id, { privacy: "ordinary" })).toThrow();
    for (const privacy of ["unknown", null, "incognito"] as never[]) {
      expect(isOrdinary({ privacy })).toBe(false);
      expect(() => next.insertThread({ ...row, id: "invalid", privacy })).toThrow(/privacy/);
      expect(next.getLocalThread("invalid")).toBeUndefined();
    }
    next["db"].close();
  });

  it("protects private worktrees from orphan cleanup and refuses duplicate assistant setup before writing", async () => {
    const { backend, store, repo, project, dir } = await makeProject();
    const path = join(backend.getSettings().worktreesDir, "repo", secret);
    sh(repo, "worktree", "add", "-q", "-b", "test/private", path);
    store.insertThread({ ...row, privacy: "private", projectId: project.id, workspace: "worktree", cwd: path, worktreePath: path });
    store.insertThread({ ...row, projectId: project.id, id: "visible" });
    await expect(backend.removeProject(project.id)).rejects.toThrow();
    expect(store.getThread("visible")).toBeDefined();
    expect(store.getLocalThread(row.id)?.worktreePath).toBe(path);
    expect(await backend.listDiskWorktrees()).toEqual([]);
    await expect(backend.removeDiskWorktree(path)).rejects.toThrow();
    expect(existsSync(path)).toBe(true);
    store.insertProject({ id: "home", name: secret, path: join(dir, "home"), assistant: true, setupScript: "", createdAt: 0 });
    store.insertThread({ ...row, id: "assistant", assistant: true, projectId: "home", privacy: "private" });
    const folder = join(dir, "other");
    await expect(backend.createAssistant({ folder })).rejects.toThrow(/already/);
    expect(existsSync(folder)).toBe(false);
    expect(localEvent({ type: "project-collapse-changed", projectId: "home", collapsed: true }, store)).toBe(true);
  });

  it.each([true, false])("blocks ordinary queue access and private MCP callers (assistant %s)", async assistant => {
    const { store, backend, project, dir } = await makeProject();
    const home = assistant ? store.insertProject({ id: "home", name: secret, path: join(dir, "home"), assistant, setupScript: "", createdAt: 0 }) : project;
    const t = store.insertThread({ ...row, id: "hidden", projectId: home.id, assistant, privacy: "private" });
    const ordinary = store.insertThread({ ...row, projectId: project.id });
    store.enqueue({ id: "draft", threadId: t.id, text: secret, fromUser: true, attachments: [], createdAt: 1 });
    expect(backend.getQueue(t.id).items).toEqual([]);
    backend.removeQueuedMessage("draft");
    expect(store.getQueued("draft")?.text).toBe(secret);
    for (const caller of [ordinary, t]) {
      const tools = nimisMcp(backend, caller.id);
      const list = tools.server().tools.find(x => x.name === "list_projects")!;
      for (const result of [await tools.call("list_projects", {}), await list.run({})]) {
        expect(!!result.isError).toBe(caller === t);
        expect(JSON.stringify(result)).not.toContain(secret);
        if (caller === ordinary) expect(JSON.stringify(result)).toContain(project.id);
      }
    }
  });

  it.each([true, false])("keeps both MCP dispatch paths and desktop reads and controls outside the private conversation (assistant %s)", async assistant => {
    const { store, backend, project } = await makeProject();
    const self = store.insertThread({ ...row, projectId: project.id, assistant });
    const t = store.insertThread({ ...self, assistant: false, id: "hidden", title: secret, privacy: "private" });
    const event = store.appendEvent(t.id, { kind: "user", text: secret });
    expect(localEvent({ type: "thread-event", event }, store)).toBe(true);
    const tools = nimisMcp(backend, self.id);
    const listed = await tools.call("list_threads", {});
    expect(listed.isError).toBeFalsy();
    expect(JSON.stringify(listed)).toContain(self.id);
    expect(JSON.stringify(listed)).not.toContain(secret);
    for (const name of ["get_thread", "get_events", "send_message", "watch_thread"] as const) {
      const args = { threadId: t.id, text: "hello", events: ["finished"] };
      for (const result of [await tools.call(name, args), await tools.server().tools.find(x => x.name === name)!.run(args)]) {
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).not.toContain(secret);
      }
    }
    const hidden = nimisMcp(backend, t.id);
    const input = { threadId: self.id, text: secret };
    expect((await hidden.call("send_message", input)).isError).toBe(true);
    expect((await hidden.server().tools.find(x => x.name === "send_message")!.run(input)).isError).toBe(true);
    expect(backend.getEvents(self.id)).toEqual([]);
    expect(store.watchersOf(t.id)).toEqual([]);
    for (const control of [true, false]) {
      const peer = new PairedThreads(backend, store, control);
      await expect(peer.handle({ kind: "send", id: t.id, operation: randomUUID(), revision: "", text: "hello" }, () => {})).rejects.toThrow(control ? /unavailable/ : /view only/i);
      expect(store.listQueue(t.id)).toEqual([]);
      expect(store.listEvents(t.id)).toEqual([event]);
      expect(peer.directory().threads.map(t => t.id)).toEqual([self.id]);
      expect(await peer.handle({ kind: "read", id: t.id, after: 0 }, () => {})).toEqual({ missingThread: true });
      await expect(peer.handle({ kind: "changes", id: t.id }, () => {})).rejects.toThrow(/unavailable/);
    }
  });
});
