import { describe, expect, it, vi } from "vitest";
import { FakeSpeech } from "../../sandbox/fakeSpeech";
import { makeBackend, tempDir } from "../../test/helpers";
import { createHandlers } from "../api";
import { FakeCodexServer } from "./fakeServer";
import { cachedCodexModels, listCodexModels } from "./models";

const nova = { value: "gpt-6.10-nova", label: "Nova" };

describe("Codex model discovery", () => {
  it("compares all visible versions across pages and preserves family order", async () => {
    const server = new FakeCodexServer({
      "model/list": ({ cursor }) => cursor === null
        ? { data: [{ model: "gpt-6.9-nova" }, { model: "gpt-6-sol" }, { model: "gpt-7-nova", hidden: true }], nextCursor: "more" }
        : { data: [
            { id: "internal", model: nova.value, displayName: nova.label },
            { model: "gpt-6.1-sol" }, { model: "gpt-5-sol" }, { model: "o3" }, { model: "o3" },
            null, {}, { model: "claude-other" }, { model: "unknown" },
          ], nextCursor: null },
    });
    expect(await listCodexModels(() => server)).toEqual([nova, { value: "gpt-6.1-sol", label: "gpt-6.1-sol" }, { value: "o3", label: "o3" }]);
    expect(server.requests.map((r) => r.method)).toEqual(["initialize", "model/list", "model/list"]);
    expect(server.last("model/list")).toEqual({ cursor: "more", includeHidden: false });
    expect(server.closed).toBe(true);
  });

  it("discards partial results on a repeated cursor and closes a hung server", async () => {
    const looping = new FakeCodexServer({ "model/list": () => ({ data: [{ model: "o3" }], nextCursor: "again" }) });
    await expect(listCodexModels(() => looping)).rejects.toThrow(/cursor/);
    expect(looping.closed).toBe(true);
    const stuck = new FakeCodexServer({ initialize: () => new Promise(() => {}) });
    await expect(listCodexModels(() => stuck, 10)).rejects.toThrow(/timed out/);
    expect(stuck.closed).toBe(true);
  });

  it("shares in-flight requests, retries failures and empty lists, then caches success", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    try {
      const load = vi.fn(async () => [nova]).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([]);
      const models = cachedCodexModels(load);
      expect(await Promise.all([models(), models()])).toEqual([undefined, undefined]);
      expect(await models()).toBeUndefined();
      expect(load).toHaveBeenCalledTimes(1);
      now.mockReturnValue(300_000);
      expect(await models()).toBeUndefined();
      now.mockReturnValue(600_000);
      expect(await models()).toEqual([nova]);
      now.mockReturnValue(900_000);
      expect(await models()).toEqual([nova]);
      expect(load).toHaveBeenCalledTimes(3);
      expect(models.peek()).toEqual([nova]);
      now.mockReturnValue(4_200_000);
      expect(models.peek()).toBeUndefined();
      expect(load).toHaveBeenCalledTimes(3);
      await models();
      expect(load).toHaveBeenCalledTimes(4);
    } finally {
      now.mockRestore();
    }
  });

  it("only discovers on request when Codex is installed and enabled", async () => {
    let installed = false;
    const { backend } = await makeBackend(tempDir(), { backend: { findAgent: () => installed ? "/opt/codex" : null } });
    const codexModels = vi.fn(async () => [nova]);
    const handlers = createHandlers(backend, {
      codexModels, pickDirectory: async () => null, openPath: vi.fn(), launch: vi.fn(), speech: new FakeSpeech(() => {}),
    });
    await backend.updateSettings({ providers: ["codex"] });
    await handlers.providerStatus(true);
    installed = true;
    await handlers.providerStatus();
    await backend.updateSettings({ providers: ["claude"] });
    await handlers.providerStatus(true);
    expect(codexModels).not.toHaveBeenCalled();
    await backend.updateSettings({ providers: ["codex"] });
    expect(await handlers.providerStatus(true)).toContainEqual(expect.objectContaining({ provider: "codex", models: [nova] }));
    expect(backend.discoveredCodexModels()).toEqual([nova]);
    expect(codexModels).toHaveBeenCalledOnce();
  });
});
