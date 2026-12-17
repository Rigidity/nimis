import { describe, expect, it, vi } from "vitest";
import type { BrowserState } from "@shared/types";
import { DEMO_PAGES, FakeBrowserHost } from "../sandbox/fakeBrowser";
import { browserPartition } from "./browser";
import { browserTools } from "./browserTools";

const BASE = "http://127.0.0.1:9/";

/** Serves the sandbox's demo pages at BASE; anything else is refused like a closed port. */
async function demoFetch(url: string) {
  const html = DEMO_PAGES[new URL(url).pathname];
  if (!url.startsWith(BASE) || !html) throw new Error("fetch failed", { cause: new Error("connect ECONNREFUSED") });
  return { ok: true, status: 200, text: async () => html };
}

function setup() {
  const updates: { threadId: string; state: BrowserState | null }[] = [];
  const host = new FakeBrowserHost((threadId, state) => updates.push({ threadId, state }), { fetch: demoFetch });
  const { tools } = browserTools("t1", browserPartition("p1"), host, () => browserPartition("p1"));
  const call = async (name: string, input: Record<string, unknown> = {}) => {
    const t = tools.find((x) => x.name === name);
    if (!t) throw new Error(`no tool ${name}`);
    const result = await t.run(input);
    const text = result.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
    return { result, text, isError: result.isError === true };
  };
  return { host, updates, call };
}

describe("browser tools", () => {
  it("offers the tools the agent needs", () => {
    expect(browserTools("t1", "p1", new FakeBrowserHost(() => {}), () => "p1").tools.map((x) => x.name)).toEqual([
      "navigate",
      "snapshot",
      "screenshot",
      "click",
      "type",
      "press_key",
      "scroll",
      "evaluate",
      "wait_for",
      "set_viewport",
      "console_messages",
      "clear_console",
      "get_browser_state",
    ]);
  });

  it("opens the thread's page on first use, which tells the UI so it can show it", async () => {
    const { host, updates, call } = setup();
    expect(host.state("t1")).toBeNull();
    const { text, isError } = await call("navigate", { url: `${BASE}browser-demo/` });
    expect(isError).toBe(false);
    expect(text).toContain(`"Demo shop" at ${BASE}browser-demo/`);
    expect(updates[0]).toMatchObject({ threadId: "t1", state: { url: "about:blank" } });
    expect(updates.at(-1)?.state).toMatchObject({ url: `${BASE}browser-demo/`, title: "Demo shop", loading: false, canGoBack: true });
    // Other threads' pages are untouched.
    expect(host.state("t2")).toBeNull();
  });

  it("opens the page in the project's partition", async () => {
    const host = new FakeBrowserHost(() => {}, { fetch: demoFetch });
    await browserTools("t1", browserPartition("p1"), host, () => browserPartition("p1")).tools[1].run({});
    expect(host.partitions.get("t1")).toBe(browserPartition("p1"));
  });

  it("normalizes URLs and refuses what isn't one, or schemes the browser won't open", async () => {
    const { host, call } = setup();
    await call("navigate", { url: "127.0.0.1:9/browser-demo/" });
    expect(host.state("t1")?.url).toBe(`${BASE}browser-demo/`);
    expect(await call("navigate", { url: "not a url" })).toMatchObject({ isError: true, text: '"not a url" isn\'t a URL.' });
    expect(await call("navigate", { url: "chrome://settings" })).toMatchObject({ isError: true });
    expect((await call("navigate", {})).isError).toBe(true);
    expect((await call("navigate", { url: BASE, action: "back" })).isError).toBe(true);
  });

  it("reports a page that didn't load as a tool error", async () => {
    const { host, call } = setup();
    const { isError, text } = await call("navigate", { url: "http://localhost:1/" });
    expect(isError).toBe(true);
    expect(text).toMatch(/didn't load: connect ECONNREFUSED/);
    expect(host.state("t1")?.error).toMatch(/ECONNREFUSED/);
    expect((await call("console_messages")).text).toMatch(/\[load failed\]/);
  });

  it("goes back and forward", async () => {
    const { host, call } = setup();
    await call("navigate", { url: `${BASE}browser-demo/` });
    await call("navigate", { url: `${BASE}browser-demo/about` });
    await call("navigate", { action: "back" });
    expect(host.state("t1")).toMatchObject({ url: `${BASE}browser-demo/`, canGoForward: true });
    await call("navigate", { action: "forward" });
    expect(host.state("t1")?.url).toBe(`${BASE}browser-demo/about`);
    expect(await call("navigate", { action: "forward" })).toMatchObject({ isError: true, text: "There's no page to go forward to." });
  });

  it("snapshots the page with refs that click and type take", async () => {
    const { host, call } = setup();
    await call("navigate", { url: `${BASE}browser-demo/` });
    const { text } = await call("snapshot");
    expect(text).toContain('heading(1) "Welcome to the demo shop"');
    const about = /\[(e\d+)\] link "About"/.exec(text)?.[1];
    const email = /\[(e\d+)\] textbox "Email"/.exec(text)?.[1];
    expect(about && email).toBeTruthy();

    expect((await call("type", { ref: email, text: "me@example.com", submit: true })).text).toBe('Typed into textbox "Email" and pressed Enter.');
    expect(host.inputs.map((i) => i.action)).toEqual(["type", "press"]);

    const clicked = await call("click", { ref: about });
    expect(clicked.text).toContain('Clicked link "About"');
    expect(host.state("t1")?.url).toBe(`${BASE}browser-demo/about`);
    // Refs belong to the snapshot they came from.
    expect((await call("click", { ref: "e99" })).isError).toBe(true);
  });

  it("takes exactly one target", async () => {
    const { call } = setup();
    expect(await call("click", {})).toMatchObject({ isError: true, text: "Say what to click: a ref, a selector, or x and y." });
    expect(await call("click", { ref: "e1", selector: "a" })).toMatchObject({ isError: true, text: "Give only one of ref, selector, or x and y." });
    expect(await call("click", { x: 10 })).toMatchObject({ isError: true, text: "Give both x and y." });
    expect((await call("click", { x: 10, y: 20 })).isError).toBe(false);
  });

  it("returns screenshots as images", async () => {
    const { call } = setup();
    const { result } = await call("screenshot");
    expect(result.content[0]).toMatchObject({ type: "image", mimeType: "image/png" });
    expect((result.content[0] as { data: string }).data.length).toBeGreaterThan(0);
  });

  it("presses keys, scrolls and waits", async () => {
    const { host, call } = setup();
    await call("navigate", { url: `${BASE}browser-demo/` });
    expect((await call("press_key", { key: "Shift+Tab" })).text).toBe("Pressed Shift+Tab.");
    expect((await call("press_key", { key: "Banana" })).isError).toBe(true);
    await call("scroll", {});
    expect(host.inputs.at(-1)).toMatchObject({ action: "scroll", detail: "0,600" });
    expect((await call("wait_for", { text: "Teapot", timeout_ms: 10 })).isError).toBe(false);
    expect(await call("wait_for", { text: "Spaceship", timeout_ms: 10 })).toMatchObject({ isError: true, text: 'The page didn\'t show the text "Spaceship" within 10 ms.' });
    expect((await call("wait_for", { timeout_ms: 1 })).text).toBe("Waited 1 ms.");
  });

  it("sets the page's viewport", async () => {
    const { host, call } = setup();
    await call("navigate", { url: `${BASE}browser-demo/` });
    expect(host.state("t1")?.viewport).toBe("desktop");
    // It doesn't answer until the page has laid out at its new size.
    let settled = false;
    host.settle = async () => {
      await new Promise((r) => setTimeout(r, 10));
      settled = true;
    };
    expect((await call("set_viewport", { width: 390 })).text).toBe("The page's viewport is now: 390 px wide.");
    expect(settled).toBe(true);
    expect(host.state("t1")?.viewport).toBe(390);
    expect((await call("snapshot")).text).toContain("Viewport: 390×800");
    await call("set_viewport", { width: "fit" });
    expect(host.state("t1")?.viewport).toBe("fit");
    host.place("t1", { x: 0, y: 0, width: 560, height: 700 });
    expect((await call("snapshot")).text).toContain("Viewport: 560×700");
    await call("set_viewport", { width: "desktop" });
    // A desktop page in a tall, narrow panel is no taller than a 5:4 screen, not 1280×1600.
    expect((await call("snapshot")).text).toContain("Viewport: 1280×1024");
    // The schema refuses these before the handler runs; the handler refuses them too.
    for (const width of [12, 390.5, "mobile"]) expect((await call("set_viewport", { width })).isError).toBe(true);
    expect(host.state("t1")?.viewport).toBe("desktop");
  });

  it("turns a host's errors into tool errors rather than throwing", async () => {
    const { call } = setup();
    expect(await call("evaluate", { expression: "1 + 1" })).toMatchObject({ isError: true, text: expect.stringMatching(/can't run JavaScript/) });
    expect(await call("evaluate", { expression: "document.title" })).toMatchObject({ isError: false, text: '""' });
  });
});

describe("live browser access", () => {
  it("rejects every cached tool after losing or changing the owner", async () => {
    const host = new FakeBrowserHost(() => {});
    let owner: string | undefined;
    const { tools } = browserTools("t", "original", host, () => owner);
    for (owner of [undefined, "other"]) {
      for (const tool of tools) {
        expect(await tool.run({})).toMatchObject({ isError: true, content: [{ text: "Browser profile unavailable." }] });
      }
    }
    expect(host.state("t")).toBeNull();
  });

  it("rechecks after opening and before sending inputs", async () => {
    let owner = "original";
    const host = new FakeBrowserHost(() => { owner = "other"; });
    const { tools } = browserTools("t", owner, host, () => owner);
    expect(await tools.find(t => t.name === "press_key")!.run({ key: "Enter" })).toMatchObject({ isError: true });
    expect(host.inputs).toEqual([]);
  });

  it.each(["navigate", "click", "screenshot"])("does not inspect state after revocation during %s", async name => {
    const host = new FakeBrowserHost(() => {});
    let owner: string | undefined = "original";
    const { tools } = browserTools("t", owner, host, () => owner);
    const state = vi.spyOn(host, "state");
    const revoke = () => { owner = undefined; state.mockClear(); };
    vi.spyOn(host, "navigate").mockImplementationOnce(async () => revoke());
    vi.spyOn(host, "click").mockImplementationOnce(async () => { revoke(); return "link"; });
    vi.spyOn(host, "screenshot").mockImplementationOnce(async () => {
      revoke();
      return { data: "", width: 1, height: 1, mimeType: "image/png" };
    });
    const result = await tools.find(t => t.name === name)!.run({ url: BASE, ref: "e1" });
    expect(owner).toBeUndefined();
    expect(result).toMatchObject({ isError: true });
    expect(state).not.toHaveBeenCalled();
  });

  it.each(["press_key", "snapshot"])("checks the partition at %s after a page replacement", async name => {
    const host = new FakeBrowserHost(() => {});
    const { tools } = browserTools("t", "original", host, () => "original");
    const pending = tools.find(t => t.name === name)!.run({ key: "Enter" });
    host.close("t");
    host.open("t", browserPartition("replacement"));
    expect(await pending).toMatchObject({ isError: true });
    expect(host.inputs).toEqual([]);
  });

  it.each(["revoke", "replace"])("does not submit after a change during typing (%s)", async change => {
    const host = new FakeBrowserHost(() => {});
    let owner: string | undefined = "original";
    const { tools } = browserTools("t", owner, host, () => owner);
    vi.spyOn(host, "type").mockImplementationOnce(async () => {
      if (change === "revoke") owner = undefined;
      else {
        host.close("t");
        host.open("t", browserPartition("replacement"));
      }
      return "field";
    });
    expect(await tools.find(t => t.name === "type")!.run({ text: "demo", submit: true })).toMatchObject({ isError: true });
    expect(host.inputs).toEqual([]);
  });

  it("rejects the replacement profile while waiting for the viewport", async () => {
    const host = new FakeBrowserHost(() => {});
    const { tools } = browserTools("t", "original", host, () => "original");
    vi.spyOn(host, "setViewport").mockImplementationOnce(() => {
      host.close("t");
      host.open("t", browserPartition("replacement"));
    });
    expect(await tools.find(t => t.name === "set_viewport")!.run({ width: 800 })).toMatchObject({ isError: true });
  });

  it("refuses a different open partition even for inspection and recovers after close", async () => {
    const host = new FakeBrowserHost(() => {});
    host.open("t", browserPartition("other"));
    const { tools } = browserTools("t", browserPartition("current"), host, () => browserPartition("current"));
    for (const name of ["snapshot", "console_messages", "clear_console", "get_browser_state"]) {
      expect(await tools.find(t => t.name === name)!.run({})).toMatchObject({
        isError: true, content: [{ text: expect.stringContaining("Browser profile unavailable") }],
      });
    }
    expect(host.partitions.get("t")).toBe(browserPartition("other"));
    host.close("t");
    expect((await tools.find(t => t.name === "snapshot")!.run({})).isError).toBeFalsy();
    expect(host.partitions.get("t")).toBe(browserPartition("current"));
  });
});
