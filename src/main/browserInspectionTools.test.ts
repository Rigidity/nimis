import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { FakeBrowserHost } from "../sandbox/fakeBrowser";
import { browserPartition, NO_PAGE } from "./browser";
import { browserTools } from "./browserTools";

function setup() {
  const updates = vi.fn();
  const host = new FakeBrowserHost(updates, { fetch: async () => { throw new Error("offline"); } });
  const { tools } = browserTools("caller", browserPartition("project"), host, () => browserPartition("project"));
  const find = (name: string) => tools.find((t) => t.name === name)!;
  return { host, updates, read: find("console_messages"), clear: find("clear_console"), state: find("get_browser_state") };
}

describe("browser inspection", () => {
  it("marks only reads as read-only and never opens a missing page", async () => {
    const { host, updates, read, clear, state } = setup();
    expect(read.readOnly).toBe(true);
    expect(state.readOnly).toBe(true);
    expect(clear).toMatchObject({ readOnly: false, destructive: true });
    expect((await state.run({})).content).toEqual([{ type: "text", text: "null" }]);
    for (const tool of [read, clear]) {
      expect(await tool.run({})).toMatchObject({ isError: true, content: [{ text: NO_PAGE }] });
    }
    expect(updates).not.toHaveBeenCalled();
    expect(host.state("caller")).toBeNull();
  });

  it("rejects legacy drains even after runner parsing, and invalid direct calls, before touching logs", async () => {
    const { host, read } = setup();
    const inspect = vi.spyOn(host, "consoleMessages");
    const discard = vi.spyOn(host, "clearConsole");
    const schema = z.object(read.shape);
    expect(schema.safeParse({ clear: "true" }).success).toBe(false);
    for (const args of [schema.parse({ clear: true }), { clear: "false" }, { clear: null }]) {
      expect(await read.run(args)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("clear_console") }] });
    }
    expect(inspect).not.toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();
  });

  it("limits long page strings and keeps host details out of state", async () => {
    const { host, state } = setup();
    const page = host.open("caller", browserPartition("project"));
    vi.spyOn(host, "state").mockReturnValue({ ...page, title: "x".repeat(5000) });
    const [result] = (await state.run({})).content;
    expect(result.type === "text" && JSON.parse(result.text)).toEqual({
      url: "about:blank",
      title: "x".repeat(4096) + "…",
      error: null,
      loading: false,
      canGoBack: false,
      canGoForward: false,
      viewport: "desktop",
    });
  });

  it("preserves messages until explicitly cleared and confines all operations to the caller", async () => {
    const { host, read, clear, state } = setup();
    for (const id of ["caller", "other"]) {
      host.open(id, browserPartition("project"));
      await expect(host.navigate(id, { kind: "url", url: `https://${id}.invalid/` }, 100)).rejects.toThrow("offline");
    }
    const spoof = { threadId: "other" };
    const snapshot = host.consoleMessages("caller");
    expect(snapshot.join("")).toContain("[load failed]");
    const first = await read.run(spoof);
    expect(first.content).toEqual([{ type: "text", text: snapshot.join("\n") }]);
    expect(await read.run(z.object(read.shape).parse({ clear: false }))).toEqual(first);
    expect(await read.run({ clear: true })).toMatchObject({ isError: true });
    expect(await read.run({})).toEqual(first);
    const [result] = (await state.run(spoof)).content;
    expect(result.type === "text" && JSON.parse(result.text)).toMatchObject({
      url: "https://caller.invalid/", loading: false, viewport: "desktop", canGoBack: true, canGoForward: false,
    });
    expect((await clear.run(spoof)).content).toEqual([{ type: "text", text: "Console messages cleared." }]);
    expect((await read.run({})).content).toEqual([{ type: "text", text: "No console messages." }]);
    expect(snapshot).toHaveLength(1);
    expect(host.consoleMessages("other")).toHaveLength(1);
  });
});
