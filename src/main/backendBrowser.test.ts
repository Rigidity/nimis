import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BROWSER_TOOL_PREFIX, type BrowserState } from "@shared/types";
import { DEMO_PAGES, FakeBrowserHost } from "../sandbox/fakeBrowser";
import { makeProject, waitFor } from "../test/helpers";
import { withoutImageData } from "./backend";
import { browserPartition } from "./browser";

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

type Block = { type: string; name?: string; content?: unknown };
/** The browser tool calls the thread's session made, by short name, in order. */
function browserCalls(events: { event: { kind: string; message?: unknown } }[]): string[] {
  return events.flatMap((e) => {
    const m = e.event.kind === "sdk" ? (e.event.message as { type: string; message?: { content?: Block[] } }) : null;
    if (m?.type !== "assistant") return [];
    return (m.message?.content ?? []).flatMap((b) => (b.type === "tool_use" && b.name?.startsWith(BROWSER_TOOL_PREFIX) ? [b.name.slice(BROWSER_TOOL_PREFIX.length)] : []));
  });
}

describe("the embedded browser", () => {
  it("gives the session browser tools that act on its own thread's page", async () => {
    const t = await browsing();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "browse the shop", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");

    expect(browserCalls(t.backend.getEvents(thread.id))).toEqual(["navigate", "snapshot", "click", "screenshot"]);
    // The agent followed the About link in the thread's page, which the UI heard about as it happened.
    expect(t.browser.state(thread.id)).toMatchObject({ url: `${BASE}browser-demo/about`, title: "About the demo shop" });
    expect(t.updates.every((u) => u.threadId === thread.id)).toBe(true);
    expect(t.updates[0].state?.url).toBe("about:blank");
    expect(t.backend.getBrowser(thread.id)?.url).toBe(`${BASE}browser-demo/about`);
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
    const images = t.backend.getEvents(thread.id).flatMap((e) => {
      const m = e.event.kind === "sdk" ? (e.event.message as { type: string; message?: { content?: Block[] } }) : null;
      if (m?.type !== "user") return [];
      return (m.message?.content ?? []).flatMap((b) => (b.type === "tool_result" && Array.isArray(b.content) ? (b.content as { type: string; source?: { data: string } }[]) : [])).filter((c) => c.type === "image");
    });
    expect(images).toHaveLength(1);
    expect(images[0].source?.data).toBe("");
    // But saved to a file the timeline shows it from, which goes with the thread.
    const name = (images[0] as { nimisImage?: string }).nimisImage!;
    expect(name).toMatch(/^[0-9a-f]{64}\.png$/);
    expect(t.backend.toolImage(thread.id, name)).toMatch(/^data:image\/png;base64,iVBORw0KGgo/);
    await t.backend.deleteThread(thread.id, false);
    expect(t.backend.toolImage(thread.id, name)).toBeNull();
  });

  /** Runs a "browse" turn, whose screenshot is saved for the thread, and returns the image's file name. */
  async function browseAndShoot(t: Awaited<ReturnType<typeof browsing>>, workspace: "local" | "worktree") {
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "browse", workspace, permissionMode: "bypassPermissions" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
    const name = JSON.stringify(t.backend.getEvents(thread.id)).match(/"nimisImage":"([^"]+)"/)?.[1];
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
    (t.backend as unknown as { onSdkMessage(threadId: string, message: unknown): void }).onSdkMessage(thread.id, late);
    expect(existsSync(join(t.dir, "images", thread.id))).toBe(false);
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
    await waitFor(() => t.backend.getBrowser(thread.id)?.title === "Demo shop", "the page to load");
    await expect(t.backend.navigateBrowser(thread.id, { kind: "url", url: "javascript:alert(1)" })).rejects.toThrow(/only opens http/);
    t.backend.placeBrowser(thread.id, { x: 1, y: 2, width: 3, height: 4 });
    expect(t.browser.placement(thread.id)).toEqual({ x: 1, y: 2, width: 3, height: 4 });

    // Pages lay out at desktop width until the user (or the agent) picks another.
    expect(t.backend.getBrowser(thread.id)?.viewport).toBe("desktop");
    t.backend.setBrowserViewport(thread.id, 390);
    expect(t.backend.getBrowser(thread.id)?.viewport).toBe(390);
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

describe("withoutImageData", () => {
  it("drops image data from tool results and leaves other messages as they are", () => {
    const message = {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "x", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }, { type: "text", text: "hi" }] },
        ],
      },
    } as never;
    const stored = withoutImageData(message) as unknown as { message: { content: { content: unknown[] }[] } };
    expect(stored.message.content[0].content).toEqual([{ type: "image", source: { type: "base64", media_type: "image/png", data: "" } }, { type: "text", text: "hi" }]);
    // The original isn't changed (the SDK may still hold it).
    expect(JSON.stringify(message)).toContain("AAAA");
    const plain = { type: "user", message: { role: "user", content: "text" } } as never;
    expect(withoutImageData(plain)).toBe(plain);
  });

  it("hands each image to `save` first and keeps the name it gives", () => {
    const message = {
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "x",
            content: [
              { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
              { type: "image", data: "BBBB", mimeType: "image/svg+xml" },
            ],
          },
        ],
      },
    } as never;
    const saved: string[] = [];
    const stored = withoutImageData(message, (type, data) => {
      saved.push(`${type} ${data}`);
      return type === "image/png" ? "a.png" : null;
    }) as unknown as { message: { content: { content: unknown[] }[] } };
    expect(saved).toEqual(["image/png AAAA", "image/svg+xml BBBB"]);
    expect(stored.message.content[0].content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: "" }, nimisImage: "a.png" },
      { type: "image", data: "", mimeType: "image/svg+xml" },
    ]);
  });

  it("drops image data from the tool's own output too, which for MCP tools repeats the content", () => {
    const message = {
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: [{ type: "text", text: "shot" }] }] },
      tool_use_result: [
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "BBBB" } },
        { type: "image", data: "CCCC", mimeType: "image/jpeg" },
        // A Read of a picture.
        { type: "image", file: { base64: "DDDD", type: "image/png" } },
      ],
    } as never;
    const stored = JSON.stringify(withoutImageData(message));
    expect(stored).not.toContain("BBBB");
    expect(stored).not.toContain("CCCC");
    expect(stored).not.toContain("DDDD");
    expect(stored).toContain('"text":"shot"');
  });
});
