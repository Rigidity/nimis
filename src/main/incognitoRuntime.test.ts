import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { query, type Query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { FakeProcesses, processRow } from "../test/fakeProcesses";
import { SessionProcesses, type SessionRecord } from "./sessionProcesses";
import { MAX_ATTACHMENTS, type InlineUpload } from "@shared/types";
import { MAX_IMAGE_BASE64 } from "./attachments";
import { tempDir } from "../test/helpers";
import { FakeCodexServer } from "./codex/fakeServer";
import { processTransport } from "./codex/rpc";
import { prepareIncognitoRuntime } from "./incognitoRuntime";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });
vi.mock("./codex/rpc", { spy: true });

const marker = "hidden conversation 418";
const claudeReceived = vi.fn();
let server: FakeCodexServer;
let registry: SessionProcesses;

beforeEach(() => {
  registry = new SessionProcesses({ load: () => [], save: () => {} });
  vi.spyOn(registry, "track").mockResolvedValue(true);
  vi.stubEnv("OPENAI_API_KEY", "fake-openai");
  vi.stubEnv("ANTHROPIC_API_KEY", "fake-anthropic");
  vi.stubEnv("NIMIS_TEST_SECRET", "unrelated");
  server = new FakeCodexServer({
    "thread/start": () => ({ thread: { id: "one", ephemeral: true, path: null } }),
    "turn/start": ({ input }) => {
      const text = (input as { text?: string }[]).find((part) => part.text)?.text ?? "image only";
      if (text === "fail") throw new Error(marker);
      if (text !== "wait") setImmediate(() => {
        server.notify("item/completed", { threadId: "one", turnId: text, item: { type: "agentMessage", text } });
        server.notify("turn/completed", { threadId: "one", turn: { id: text, status: "completed" } });
      });
      return { turn: { id: text } };
    },
  });
  vi.mocked(processTransport).mockImplementation((_, track) => {
    track!({ pid: 123, once: () => {} });
    return server;
  });
  vi.mocked(query).mockImplementation(({ prompt, options }) => {
    // Exercise the SDK spawn hook with a harmless process that reads no messages.
    options!.spawnClaudeCodeProcess!({ command: process.execPath, args: ["-e", "process.stdin.resume()"], env: {}, signal: new AbortController().signal });
    const messages = (prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    let interrupt: () => void;
    return {
      async next() {
        const content = (await messages.next()).value.message.content;
        claudeReceived(content);
        const text = typeof content === "string" ? content : content.find((part: { text?: string }) => part.text)?.text ?? "image only";
        if (text === "fail") throw new Error(marker);
        if (text === "wait") await new Promise<void>((done) => { interrupt = done; });
        return { done: false, value: { type: "result", subtype: "success", result: text } };
      },
      close() { interrupt?.(); },
    } as Query;
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

for (const provider of ["claude", "codex"] as const) {
  const options = { provider, model: "test" };
  it(`keeps two ${provider} turns on one isolated session without publishing history`, async () => {
    const dir = tempDir();
    const open = await prepareIncognitoRuntime(dir, registry);
    const session = await open(options);
    expect(session.privacy).toBe("incognito");
    expect(await session.send(marker)).toBe(marker);
    expect(await session.send("again")).toBe("again");
    const [folder] = await readdir(dir);
    const cwd = join(dir, folder);
    expect(registry.track).toHaveBeenCalledWith(expect.anything(), folder, provider);
    if (provider === "claude") {
      expect(query).toHaveBeenCalledTimes(1);
      const settings = vi.mocked(query).mock.calls[0][0].options!;
      expect(settings).toMatchObject({
        cwd, persistSession: false, verbatimPrompts: true, tools: [], strictMcpConfig: true, settingSources: [],
        settings: { autoMemoryEnabled: false, disableAllHooks: true },
        env: { HOME: cwd, CLAUDE_CONFIG_DIR: cwd, TMPDIR: cwd },
      });
      expect(settings.mcpServers).toEqual({});
      expect(settings.permissionMode).toBe("dontAsk");
      expect(settings.env).not.toHaveProperty("OPENAI_API_KEY");
      expect(settings.env).not.toHaveProperty("NIMIS_TEST_SECRET");
    } else {
      expect(processTransport).toHaveBeenCalledTimes(1);
      const { env, args, directBinary } = vi.mocked(processTransport).mock.calls[0][2]!;
      expect(directBinary).toBe(true);
      expect(env).toMatchObject({ HOME: cwd, CODEX_HOME: cwd, TMPDIR: cwd });
      expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
      expect(env).not.toHaveProperty("NIMIS_TEST_SECRET");
      for (const feature of ["memories", "shell_tool", "unified_exec", "shell_snapshot", "hooks", "apps", "plugins", "multi_agent", "view_image", "goals", "image_generation"]) {
        expect(args).toContain(`features.${feature}=false`);
      }
      expect(args).toContain('web_search="disabled"');
      expect(args).toContain('history.persistence="none"');
      for (const request of ["item/commandExecution/requestApproval", "item/tool/call"]) {
        expect(await server.request(request, {}).answer).toMatchObject({ error: { code: -32601 } });
      }
      expect(server.requests.map((r) => r.method)).toEqual(["initialize", "thread/start", "turn/start", "turn/start"]);
      expect(server.last("thread/start")).toEqual({ cwd, ephemeral: true, model: "test", sandbox: "read-only", approvalPolicy: "never" });
    }
    expect(await readdir(cwd)).toEqual([]);
    await session.close();
    expect(await readdir(dir)).toEqual([]);
  });

  it(`applies selected instructions only at isolated ${provider} startup`, async () => {
    const session = await (await prepareIncognitoRuntime(tempDir(), registry))(options);
    try {
      expect(await session.send("one", [], "Answer briefly.")).toBe("one");
      expect(await session.send("two")).toBe("two");
      if (provider === "claude") {
        expect(query).toHaveBeenCalledTimes(1);
        expect(vi.mocked(query).mock.calls[0][0].options).toMatchObject({
          systemPrompt: "Answer briefly.", tools: [], persistSession: false, settings: { autoMemoryEnabled: false },
        });
      } else {
        expect(server.last("thread/start")).toMatchObject({
          developerInstructions: "Answer briefly.", ephemeral: true, sandbox: "read-only", approvalPolicy: "never",
        });
      }
    } finally {
      await session.close();
    }
  });

  it(`interrupts ${provider} and rejects overlapping and late messages`, async () => {
    const dir = tempDir();
    const session = await (await prepareIncognitoRuntime(dir, registry))(options);
    await session.send(marker);
    const pending = session.send("wait");
    await expect(session.send("duplicate")).rejects.toThrow("unavailable");
    await new Promise((done) => setImmediate(done));
    await Promise.all([expect(pending).rejects.toThrow("session ended"), session.close(), session.close()]);
    await expect(session.send("late")).rejects.toThrow("unavailable");
    expect(await readdir(dir)).toEqual([]);
  });

  it(`stops before sending to ${provider} if crash recovery cannot be recorded`, async () => {
    vi.mocked(registry.track).mockResolvedValue(false);
    const session = await (await prepareIncognitoRuntime(tempDir(), registry))(options);
    await expect(session.send(marker)).rejects.toThrow("session ended");
    expect(claudeReceived).not.toHaveBeenCalled();
    expect(server.requests).toEqual([]);
  });

  it(`redacts ${provider} errors and cleans up after a failed turn`, async () => {
    const dir = tempDir();
    const session = await (await prepareIncognitoRuntime(dir, registry))(options);
    await expect(session.send("fail")).rejects.toThrow(/^Incognito session ended\.$/);
    expect(await readdir(dir)).toEqual([]);
    await expect(session.send("late")).rejects.toThrow("unavailable");
  });
}

it.each([{ ephemeral: true, path: "history.jsonl" }, { ephemeral: false, path: null }])(
  "refuses a persistent Codex thread before sending any content (%j)", async (thread) => {
    server.handle("thread/start", () => ({ thread: { id: "persistent", ...thread } }));
    const session = await (await prepareIncognitoRuntime(tempDir(), registry))({ provider: "codex", model: "test" });
    await expect(session.send(marker)).rejects.toThrow("session ended");
    expect(server.count("turn/start")).toBe(0);
    expect(server.closed).toBe(true);
  },
);

it("discards orphan state on restart without opening a provider or recovering a turn", async () => {
  const dir = tempDir();
  const open = await prepareIncognitoRuntime(dir, registry);
  await open({ provider: "claude", model: "test" });
  await writeFile(join(dir, (await readdir(dir))[0], "attachment"), marker);
  await prepareIncognitoRuntime(dir, registry);
  expect(await readdir(dir)).toEqual([]);
  expect(query).not.toHaveBeenCalled();
  expect(processTransport).not.toHaveBeenCalled();
});

it("does not fall back to a personal profile without an isolated login", async () => {
  vi.stubEnv("ANTHROPIC_API_KEY", undefined);
  vi.stubEnv("OPENAI_API_KEY", undefined);
  const dir = tempDir();
  const open = await prepareIncognitoRuntime(dir, registry);
  for (const provider of ["claude", "codex"] as const) {
    await expect(open({ provider, model: "test" })).rejects.toThrow("API key");
  }
  expect(await readdir(dir)).toEqual([]);
});

it("retains abandoned storage until the prior writer is verified stopped", async () => {
  const dir = tempDir();
  const open = await prepareIncognitoRuntime(dir, registry);
  await open({ provider: "codex", model: "test" });
  const [folder] = await readdir(dir);
  const system = new FakeProcesses([{ ...processRow(100, 1, 100, "then"), unkillable: true }]);
  let records: SessionRecord[] = [{ threadId: folder, launch: "past", provider: "codex", pid: 100, started: "then" }];
  const restart = () => prepareIncognitoRuntime(dir, new SessionProcesses({
    load: () => records, save: (saved) => { records = saved; },
  }, system));
  await expect(restart()).rejects.toThrow("cleanup blocked");
  expect(await readdir(dir)).toEqual([folder]);
  system.rows.get(100)!.unkillable = false;
  await restart();
  expect(system.rows.has(100)).toBe(false);
  expect(await readdir(dir)).toEqual([]);
});

it("blocks Codex initialization when the real process registry cannot save", async () => {
  const system = new FakeProcesses([processRow(123, 10, 123, "now")]);
  const save = vi.fn(() => { throw new Error("unavailable"); });
  const processes = new SessionProcesses({ load: () => [], save }, system);
  const open = await prepareIncognitoRuntime(tempDir(), processes);
  const session = await open({ provider: "codex", model: "test" });
  await expect(session.send(marker)).rejects.toThrow("session ended");
  expect(save).toHaveBeenCalledOnce();
  expect(JSON.stringify(save.mock.calls)).not.toContain(marker);
  expect(server.requests).toEqual([]);
  expect(server.closed).toBe(true);
});

const png = "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAGUlEQVR4nO3BMQEAAADCoPVP7WENoAAAAG4MIAABt9NlCQAAAABJRU5ErkJggg==";
const image: InlineUpload = { kind: "upload", name: marker, mediaType: "image/jpeg", data: png };
const codexOptions = { provider: "codex", model: "test" } as const;

for (const provider of ["claude", "codex"] as const) {
  it(`delivers inline ${provider} images by value without filenames or saved uploads`, async () => {
    const dir = tempDir();
    const session = await (await prepareIncognitoRuntime(dir, registry))({ provider, model: "test" });
    expect(await session.send("", [image])).toBe("image only");
    if (provider === "claude") {
      expect(claudeReceived).toHaveBeenCalledWith([{ type: "image", source: { type: "base64", media_type: "image/png", data: png } }]);
    } else {
      expect(server.last("turn/start")?.input).toEqual([{ type: "image", url: `data:image/png;base64,${png}` }]);
    }
    expect(await session.send("again")).toBe("again");
    expect(await readdir(join(dir, (await readdir(dir))[0]))).toEqual([]);
    await session.close();
    expect(await readdir(dir)).toEqual([]);
  });
}

it("refuses staged, saved, malformed and oversized attachments without ending the conversation", async () => {
  const dir = tempDir();
  const session = await (await prepareIncognitoRuntime(dir, registry))(codexOptions);
  // Pad the decoded bytes so this exercises the size limits with canonical base64.
  const bytes = Buffer.alloc(MAX_IMAGE_BASE64 * 3 / 4);
  Buffer.from(png, "base64").copy(bytes);
  const large = { ...image, data: bytes.toString("base64") };
  for (const uploads of [
    [{ kind: "staged", upload: marker }], [{ kind: "file", path: marker }], [{ ...image, data: "YWJj" }],
    [{ ...image, data: png + "!" }], [{ ...large, data: large.data + "AAAA" }],
    Array(MAX_ATTACHMENTS + 1).fill(image), Array(5).fill(large),
  ]) {
    await expect(session.send(marker, uploads as InlineUpload[])).rejects.toThrow("only supported inline images");
  }
  expect(processTransport).not.toHaveBeenCalled();
  expect(await readdir(join(dir, (await readdir(dir))[0]))).toEqual([]);
  expect(await session.send("retry", Array(4).fill(large))).toBe("retry");
  await session.close();
});

it("never falls back to ordinary browser methods on unsupported hosts", async () => {
  const host = { open: vi.fn(), close: vi.fn(), openTemporary: vi.fn() };
  const session = await (await prepareIncognitoRuntime(tempDir(), registry, host))(codexOptions);
  await expect(session.openBrowser()).rejects.toThrow("unavailable");
  await session.close();
  for (const method of Object.values(host)) expect(method).not.toHaveBeenCalled();
});

it("closes one temporary browser on provider failure and refuses late access", async () => {
  const dir = tempDir();
  const host = { openTemporary: vi.fn(), closeTemporary: vi.fn() };
  const session = await (await prepareIncognitoRuntime(dir, registry, host))(codexOptions);
  const [id] = await readdir(dir);
  await Promise.all([session.openBrowser(), session.openBrowser()]);
  expect(host.openTemporary.mock.calls).toEqual([[id]]);
  await expect(session.send("fail", [image])).rejects.toThrow("session ended");
  expect(host.closeTemporary.mock.calls).toEqual([[id]]);
  expect(await readdir(dir)).toEqual([]);
  await expect(session.openBrowser()).rejects.toThrow("unavailable");
});

it("waits for a racing open and retries failed browser cleanup without leaving provider files", async () => {
  const dir = tempDir();
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const host = { openTemporary: () => pending, closeTemporary: vi.fn().mockRejectedValueOnce(new Error(marker)) };
  const session = await (await prepareIncognitoRuntime(dir, registry, host))(codexOptions);
  const opening = session.openBrowser();
  const closing = session.close();
  expect(host.closeTemporary).not.toHaveBeenCalled();
  finish();
  await Promise.all([expect(opening).rejects.toThrow("cleanup failed"), expect(closing).rejects.toThrow("cleanup failed")]);
  expect(await readdir(dir)).toEqual([]);
  await session.close();
  expect(host.closeTemporary).toHaveBeenCalledTimes(2);
});

it("asks the host again after an earlier open and cleans up a partial reopen", async () => {
  const dir = tempDir();
  const host = { openTemporary: vi.fn(), closeTemporary: vi.fn() };
  const session = await (await prepareIncognitoRuntime(dir, registry, host))(codexOptions);
  await session.openBrowser();
  host.openTemporary.mockRejectedValueOnce(new Error(marker));
  await expect(session.openBrowser()).rejects.toThrow(/^Temporary browser unavailable\.$/);
  expect(host.closeTemporary).toHaveBeenCalledOnce();
  expect(await readdir(dir)).toEqual([]);
});
