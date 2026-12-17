import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isOrdinary, localEvent } from "@shared/privacy";
import { makeProject, tempDir } from "../test/helpers";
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
    store.insertProject({ id: "home", name: secret, path: "/home", assistant: true, setupScript: "", createdAt: 0 });
    const t = store.insertThread({ ...row, projectId: "home", assistant: true, id: "hidden", title: secret, privacy: "private", sessionId: "s" });
    const { seq } = store.appendEvent(t.id, { kind: "user", text: secret });
    expect(store.rotateAssistant(t.id, "s", seq, secret)).toBe(true);
    store["db"].close();
    const next = new Store(file);
    expect(next.getLocalThread(t.id)).toMatchObject({ privacy: "private", title: secret });
    expect(next.continuity(t.id)?.summary).toBe(secret);
    expect(next.getAssistantThread()).toBeUndefined();
    expect(next.getThread(t.id)).toBeUndefined();
    expect(next.listProjects().map(p => p.id)).toEqual(["p"]);
    expect(next.listThreads().map(t => t.id)).toEqual([row.id]);
    expect(next.search(secret)).toEqual([]);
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

  it("keeps both MCP dispatch paths and desktop reads and controls outside the private conversation", async () => {
    const { store, backend, project } = await makeProject();
    const self = store.insertThread({ ...row, projectId: project.id });
    const t = store.insertThread({ ...self, id: "hidden", title: secret, privacy: "private" });
    const event = store.appendEvent(t.id, { kind: "user", text: secret });
    expect(localEvent({ type: "thread-event", event }, store)).toBe(true);
    const tools = nimisMcp(backend, self.id);
    expect(JSON.stringify(await tools.call("list_threads", {}))).not.toContain(secret);
    for (const name of ["get_thread", "get_events", "send_message", "watch_thread"] as const) {
      const args = { threadId: t.id, text: "hello", events: ["finished"] };
      for (const result of [await tools.call(name, args), await tools.server().tools.find(x => x.name === name)!.run(args)]) {
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).not.toContain(secret);
      }
    }
    expect((await nimisMcp(backend, t.id).call("send_message", { threadId: self.id, text: secret })).isError).toBe(true);
    expect(backend.getEvents(self.id)).toEqual([]);
    expect(store.watchersOf(t.id)).toEqual([]);
    for (const control of [true, false]) {
      const peer = new PairedThreads(backend, store, control);
      expect(peer.directory().threads.map(t => t.id)).toEqual([self.id]);
      expect(await peer.handle({ kind: "read", id: t.id, after: 0 }, () => {})).toEqual({ missingThread: true });
      await expect(peer.handle({ kind: "changes", id: t.id }, () => {})).rejects.toThrow(/unavailable/);
    }
  });
});
