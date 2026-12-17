import { NO_PROJECT } from "@shared/types";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BROWSER_TOOL_PREFIX, type BrowserState, type StoredEvent } from "@shared/types";
import { DEMO_PAGES, FakeBrowserHost } from "../sandbox/fakeBrowser";
import { makeBackend, makeProject, waitFor } from "../test/helpers";
import { feedSdk } from "../test/sdkEvents";
import { browserPartition } from "./browser";
import { ImageFiles } from "./images";

const BASE = "http://127.0.0.1:9/";

async function demoFetch(url: string) {
  const html = DEMO_PAGES[new URL(url).pathname];
  if (!html) throw new Error("fetch failed");
  return { ok: true, status: 200, text: async () => html };
}

/** A project whose backend has the sandbox's browser, with the fake agent browsing the demo pages at BASE. */
async function browsing() {
  const updates: { threadId: string; state: BrowserState | null }[] = [];
  const browser = new FakeBrowserHost((threadId, state) => updates.push({ threadId, state }), { fetch: demoFetch });
  const t = await makeProject({ backend: { browser }, fake: { browseUrl: `${BASE}browser-demo/` } });
  return { ...t, browser, updates };
}

/** The browser tool calls the thread's session made, by short name, in order. */
function browserCalls(events: StoredEvent[]): string[] {
  return events.flatMap(({ event }) =>
    event.kind !== "reply" ? [] : event.blocks.flatMap((b) => (b.type === "tool" && b.name.startsWith(BROWSER_TOOL_PREFIX) ? [b.name.slice(BROWSER_TOOL_PREFIX.length)] : [])),
  );
}

describe("the embedded browser", () => {
  it.each(["claude", "codex"] as const)("withholds browser access on new and resumed %s lookup workers", async provider => {
    const t = await browsing();
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    const workerRole = t.backend.createTemplate({ kind: "role", projectId: null, name: "Read", text: "Compare",
      workspace: null, model: null, permissionMode: null, effort: null, nimisLookupOnly: true });
    const { id } = await t.backend.createThread({ provider, projectId: t.project.id, prompt: "hello", workspace: "local", workerRole });
    await waitFor(() => t.statusOf(id) === "idle", "worker");
    expect(t.runnerThreads[0].provider).toBe(provider);
    expect(t.runners[0]["hooks"].browser).toBeUndefined();
    t.browser.open(id, browserPartition(t.project.id));
    expect(await t.backend.getBrowser(id)).toBeNull();
    expect(t.browser.state(id)).toBeNull();
    const open = vi.spyOn(t.browser, "open");
    await expect(t.backend.navigateBrowser(id, { kind: "reload" })).rejects.toThrow(/browser/i);
    expect(open).not.toHaveBeenCalled();
    expect(() => t.backend.setBrowserViewport(id, 390)).toThrow(/browser/i);
    const place = vi.spyOn(t.browser, "place");
    await t.backend.placeBrowser(id, { x: 1, y: 1, width: 100, height: 100 });
    expect(place).toHaveBeenCalledWith(id, null, undefined);
    await t.backend.placeBrowser(id, null);
    await t.backend.closeBrowser(id);
    await t.backend.settleThread(id);
    await t.backend.unsettleThread(id);
    t.backend.sendUserMessage(id, "continue");
    await waitFor(() => t.runners.length === 2 && t.statusOf(id) === "idle", "resumed worker");
    expect(t.runners[1]["hooks"].browser).toBeUndefined();
    t.backend.shutdown();
  });

  it.each(["claude", "codex"] as const)("keeps browser denial when retrying an interrupted %s worker after restart", async provider => {
    const t = await browsing();
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    const workerRole = t.backend.createTemplate({ kind: "role", projectId: null, name: "Read", text: "Compare",
      workspace: null, model: null, permissionMode: null, effort: null, nimisLookupOnly: true });
    const { id } = await t.backend.createThread({ provider, projectId: t.project.id, prompt: "use a tool", workspace: "local", workerRole });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "interrupted approval");
    t.backend.deleteTemplate(workerRole.id);
    await t.backend.shutdown();
    const next = await makeBackend(t.dir, { backend: { browser: t.browser } });
    await next.backend.resumeInterrupted();
    await waitFor(() => next.runners.length === 1, "restarted session");
    expect(next.runnerThreads[0]).toMatchObject({ id, provider, nimisLookupOnly: true });
    expect(next.runners[0]["hooks"].browser).toBeUndefined();
    await expect(next.backend.navigateBrowser(id, { kind: "reload" })).rejects.toThrow(/browser/i);
    await next.backend.shutdown();
  });

  it.each(["tool", "panel"])("revokes cached access during %s open before navigating", async path => {
    const t = await browsing();
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(id) === "idle", "worker");
    const tool = t.runners[0]["hooks"].browser!.tools.find(tool => tool.name === "navigate")!;
    const open = t.browser.open.bind(t.browser);
    const opening = vi.spyOn(t.browser, "open").mockImplementationOnce((threadId, partition) => {
      const state = open(threadId, partition);
      t.store["db"].prepare("UPDATE threads SET nimis_lookup_only = 1 WHERE id = ?").run(id);
      return state;
    });
    const navigate = vi.spyOn(t.browser, "navigate");
    const url = BASE + "browser-demo/";
    if (path === "tool") expect(await tool.run({ url })).toMatchObject({ isError: true });
    else await expect(t.backend.navigateBrowser(id, { kind: "url", url })).rejects.toThrow(/browser/i);
    expect(t.browser.state(id)).toBeNull();
    expect(await tool.run({ url })).toMatchObject({ isError: true });
    expect(opening).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
    t.backend.shutdown();
  });

  it("isolates general task browser partitions across both opening paths", async () => {
    const t = await browsing();
    const input = { projectId: NO_PROJECT, workspace: "local", permissionMode: "bypassPermissions" } as const;
    const a = await t.backend.createThread({ ...input, prompt: "browse the shop" });
    const b = await t.backend.createThread({ ...input, prompt: "hello" });
    await waitFor(() => t.statusOf(a.id) === "idle", "browser tools");
    expect(t.browser.partitions.get(a.id)).toBe(browserPartition(a.id));
    await t.backend.navigateBrowser(b.id, { kind: "url", url: BASE + "browser-demo/" });
    expect(t.browser.partitions.get(b.id)).toBe(browserPartition(b.id));
    t.backend.shutdown();
  });

  it("denies cached browser handlers from a settled runner", async () => {
    const t = await browsing();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
    const snapshot = t.runners[0]["hooks"].browser!.tools.find(tool => tool.name === "snapshot")!;
    expect((await snapshot.run({})).isError).toBeFalsy();
    await t.backend.settleThread(thread.id);
    expect(await snapshot.run({})).toMatchObject({ isError: true });
    expect(t.browser.state(thread.id)).toBeNull();
    t.backend.unsettleThread(thread.id);
    t.backend.sendUserMessage(thread.id, "hello again");
    await waitFor(() => t.runners.length === 2 && t.statusOf(thread.id) === "idle", "replacement runner");
    const replacement = t.runners[1]["hooks"].browser!.tools.find(tool => tool.name === "snapshot")!;
    expect((await replacement.run({})).isError).toBeFalsy();
    expect(await snapshot.run({})).toMatchObject({ isError: true });
  });

  it("gives the session browser tools that act on its own thread's page", async () => {
    const t = await browsing();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "browse the shop", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");

    expect(browserCalls(t.backend.getEvents(thread.id))).toEqual(["navigate", "snapshot", "click", "screenshot"]);
    // The agent followed the About link in the thread's page, which the UI heard about as it happened.
    expect(t.browser.state(thread.id)).toMatchObject({ url: `${BASE}browser-demo/about`, title: "About the demo shop" });
    expect(t.updates.every((u) => u.threadId === thread.id)).toBe(true);
    expect(t.updates[0].state?.url).toBe("about:blank");
    expect((await t.backend.getBrowser(thread.id))?.url).toBe(`${BASE}browser-demo/about`);
  });

  it("asks before each browser tool in 'Ask before tools' mode, and a denial leaves the page alone", async () => {
    const t = await browsing();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "browse", workspace: "local", permissionMode: "default" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
    const [request] = t.backend.pendingApprovals();
    expect(request).toMatchObject({ threadId: thread.id, toolName: `${BROWSER_TOOL_PREFIX}navigate`, input: { url: `${BASE}browser-demo/` } });
    // Nothing has touched the browser while it waits.
    expect(t.browser.state(thread.id)).toBeNull();

    t.backend.resolveApproval(request.id, false, "not now");
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
    expect(t.browser.state(thread.id)).toBeNull();
    expect(browserCalls(t.backend.getEvents(thread.id))).toEqual(["navigate"]);
  });

  it("runs each browser tool only once it's allowed", async () => {
    const t = await browsing();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "browse", workspace: "local", permissionMode: "default" });
    const asked: string[] = [];
    while (t.statusOf(thread.id) !== "idle") {
      const [request] = t.backend.pendingApprovals();
      if (request) {
        asked.push(request.toolName.slice(BROWSER_TOOL_PREFIX.length));
        t.backend.resolveApproval(request.id, true);
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(asked).toEqual(["navigate", "snapshot", "click", "screenshot"]);
    expect(t.browser.state(thread.id)?.url).toBe(`${BASE}browser-demo/about`);
  });

  it("stores screenshots without their image data", async () => {
    const t = await browsing();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "browse", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
    const images = t.backend.getEvents(thread.id).flatMap(({ event }) => (event.kind === "tool-results" ? event.results.flatMap((r) => r.images ?? []) : []));
    expect(images).toHaveLength(1);
    expect(images[0].data).toBeUndefined();
    // But saved to a file the timeline shows it from, which goes with the thread.
    const name = images[0].file!;
    expect(name).toMatch(/^[0-9a-f]{64}\.png$/);
    expect(t.backend.toolImage(thread.id, name)).toMatch(/^data:image\/png;base64,iVBORw0KGgo/);
    await t.backend.deleteThread(thread.id, false);
    expect(t.backend.toolImage(thread.id, name)).toBeNull();
  });

  /** Runs a "browse" turn, whose screenshot is saved for the thread, and returns the image's file name. */
  async function browseAndShoot(t: Awaited<ReturnType<typeof browsing>>, workspace: "local" | "worktree") {
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "browse", workspace, permissionMode: "bypassPermissions" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
    const name = JSON.stringify(t.backend.getEvents(thread.id)).match(/"file":"([^"]+)"/)?.[1];
    expect(name).toBeDefined();
    expect(t.backend.toolImage(thread.id, name!)).not.toBeNull();
    return { thread, name: name! };
  }

  it("removes the images of a removed project's threads", async () => {
    const t = await browsing();
    const { thread, name } = await browseAndShoot(t, "local");
    await t.backend.removeProject(t.project.id);
    expect(t.backend.toolImage(thread.id, name)).toBeNull();
  });

  it("keeps a thread's images when its delete is refused", async () => {
    const t = await browsing();
    const { thread, name } = await browseAndShoot(t, "worktree");
    writeFileSync(join(t.thread(thread.id)!.worktreePath!, "work.txt"), "unsaved\n");
    await expect(t.backend.deleteThread(thread.id, true)).rejects.toThrow(/uncommitted changes/);
    expect(t.backend.toolImage(thread.id, name)).not.toBeNull();
  });

  it("saves no images from a session's late output after its thread is deleted", async () => {
    const t = await browsing();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
    await t.backend.deleteThread(thread.id, false);
    const late = {
      type: "user",
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }] }] },
    };
    feedSdk(t.backend, thread.id, late);
    expect(existsSync(join(t.dir, "images", thread.id))).toBe(false);
  });

  it("stores an image it couldn't save as a placeholder, never as its data", async () => {
    const t = await browsing();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
    const save = vi.spyOn(ImageFiles.prototype, "save").mockReturnValue(null);
    try {
      const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } };
      feedSdk(t.backend, thread.id, {
        type: "user",
        parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: [{ type: "text", text: "Saved page.png" }, image] }] },
      });
    } finally {
      save.mockRestore();
    }
    const stored = t.backend.getEvents(thread.id).at(-1)!.event;
    expect(stored).toEqual({ kind: "tool-results", results: [{ toolId: "x", text: "Saved page.png\n[image]", isError: false }] });
    expect(JSON.stringify(stored)).not.toContain("iVBORw0KGgo=");
  });

  it("closes the thread's page when the thread is settled or deleted", async () => {
    const t = await browsing();
    const a = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local" });
    const b = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local" });
    await waitFor(() => t.statusOf(a.id) === "idle" && t.statusOf(b.id) === "idle", "the turns");
    await t.backend.navigateBrowser(a.id, { kind: "url", url: `${BASE}browser-demo/` });
    await t.backend.navigateBrowser(b.id, { kind: "url", url: `${BASE}browser-demo/` });

    await t.backend.settleThread(a.id);
    expect(t.browser.state(a.id)).toBeNull();
    expect(t.updates.at(-1)).toEqual({ threadId: a.id, state: null });
    await t.backend.deleteThread(b.id, false);
    expect(t.browser.state(b.id)).toBeNull();
  });

  it("closes every page of a project that's removed", async () => {
    const t = await browsing();
    const a = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local" });
    await waitFor(() => t.statusOf(a.id) === "idle", "the turn");
    await t.backend.navigateBrowser(a.id, { kind: "url", url: `${BASE}browser-demo/` });
    await t.backend.removeProject(t.project.id);
    expect(t.browser.state(a.id)).toBeNull();
  });

  it("leaves the page alone when the turn is stopped while a browser tool waits for approval", async () => {
    const t = await browsing();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "browse", workspace: "local", permissionMode: "default" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
    await t.backend.interruptThread(thread.id);
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn to stop");
    expect(t.backend.pendingApprovals()).toEqual([]);
    expect(t.browser.state(thread.id)).toBeNull();
    expect(t.eventKinds(thread.id)).toContain("interrupted");
  });

  it("lets the user navigate and close a thread's page", async () => {
    const t = await browsing();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
    expect(t.backend.getBrowser(thread.id)).toBeNull();

    await t.backend.navigateBrowser(thread.id, { kind: "url", url: `${BASE}browser-demo/` });
    await waitFor(() => t.browser.state(thread.id)?.title === "Demo shop", "the page to load");
    await expect(t.backend.navigateBrowser(thread.id, { kind: "url", url: "javascript:alert(1)" })).rejects.toThrow(/only opens http/);
    t.backend.placeBrowser(thread.id, { x: 1, y: 2, width: 3, height: 4 });
    expect(t.browser.placement(thread.id)).toEqual({ x: 1, y: 2, width: 3, height: 4 });

    // Pages lay out at desktop width until the user (or the agent) picks another.
    expect((await t.backend.getBrowser(thread.id))?.viewport).toBe("desktop");
    t.backend.setBrowserViewport(thread.id, 390);
    expect((await t.backend.getBrowser(thread.id))?.viewport).toBe(390);
    // The panel hears of it (and only once a change is made), so its menu and page follow.
    expect(t.updates.at(-1)?.state?.viewport).toBe(390);
    const sent = t.updates.length;
    t.backend.setBrowserViewport(thread.id, 390);
    expect(t.updates.length).toBe(sent);
    expect(() => t.backend.setBrowserViewport(thread.id, 12)).toThrow(/A viewport is/);
    expect(() => t.backend.setBrowserViewport(thread.id, "huge" as never)).toThrow(/A viewport is/);

    // The user's pages share the project's cookies with the agent's.
    expect(t.browser.partitions.get(thread.id)).toBe(browserPartition(t.project.id));

    t.backend.closeBrowser(thread.id);
    expect(t.backend.getBrowser(thread.id)).toBeNull();
    await expect(t.backend.navigateBrowser("nope", { kind: "reload" })).rejects.toThrow(/Unknown thread/);
  });

  it("without a browser, sessions get no browser tools and the calls say so", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "browse", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
    expect(browserCalls(t.backend.getEvents(thread.id))).toEqual([]);
    expect(t.backend.getBrowser(thread.id)).toBeNull();
    await expect(t.backend.navigateBrowser(thread.id, { kind: "reload" })).rejects.toThrow(/no browser/);
  });
});
