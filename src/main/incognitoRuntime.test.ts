import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { query, type Query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { tempDir } from "../test/helpers";
import { FakeCodexServer } from "./codex/fakeServer";
import { processTransport } from "./codex/rpc";
import { prepareIncognitoRuntime } from "./incognitoRuntime";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });
vi.mock("./codex/rpc", { spy: true });

const marker = "hidden conversation 418";
let server: FakeCodexServer;

beforeEach(() => {
  vi.stubEnv("OPENAI_API_KEY", "fake-openai");
  vi.stubEnv("ANTHROPIC_API_KEY", "fake-anthropic");
  vi.stubEnv("NIMIS_TEST_SECRET", "unrelated");
  server = new FakeCodexServer({
    "thread/start": () => ({ thread: { id: "one", ephemeral: true, path: null } }),
    "turn/start": ({ input }) => {
      const text = (input as { text: string }[])[0].text;
      if (text === "fail") throw new Error(marker);
      if (text !== "wait") setImmediate(() => {
        server.notify("item/completed", { threadId: "one", turnId: text, item: { type: "agentMessage", text } });
        server.notify("turn/completed", { threadId: "one", turn: { id: text, status: "completed" } });
      });
      return { turn: { id: text } };
    },
  });
  vi.mocked(processTransport).mockReturnValue(server);
  vi.mocked(query).mockImplementation(({ prompt }) => {
    const messages = (prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    let interrupt: () => void;
    return {
      async next() {
        const text = (await messages.next()).value.message.content;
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
    const open = await prepareIncognitoRuntime(dir);
    const session = await open(options);
    expect(session.privacy).toBe("incognito");
    expect(await session.send(marker)).toBe(marker);
    expect(await session.send("again")).toBe("again");
    const [folder] = await readdir(dir);
    const cwd = join(dir, folder);
    if (provider === "claude") {
      expect(query).toHaveBeenCalledTimes(1);
      const settings = vi.mocked(query).mock.calls[0][0].options!;
      expect(settings).toMatchObject({
        cwd, persistSession: false, tools: [], strictMcpConfig: true, settingSources: [],
        settings: { autoMemoryEnabled: false, disableAllHooks: true },
        env: { HOME: cwd, CLAUDE_CONFIG_DIR: cwd, TMPDIR: cwd },
      });
      expect(settings.env).not.toHaveProperty("OPENAI_API_KEY");
      expect(settings.env).not.toHaveProperty("NIMIS_TEST_SECRET");
    } else {
      expect(processTransport).toHaveBeenCalledTimes(1);
      const { env, args } = vi.mocked(processTransport).mock.calls[0][2]!;
      expect(env).toMatchObject({ HOME: cwd, CODEX_HOME: cwd, TMPDIR: cwd });
      expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
      expect(env).not.toHaveProperty("NIMIS_TEST_SECRET");
      expect(args).toContain("features.memories=false");
      expect(server.requests.map((r) => r.method)).toEqual(["initialize", "thread/start", "turn/start", "turn/start"]);
      expect(server.last("thread/start")).toEqual({ cwd, ephemeral: true, model: "test", sandbox: "read-only", approvalPolicy: "never" });
    }
    expect(await readdir(cwd)).toEqual([]);
    await session.close();
    expect(await readdir(dir)).toEqual([]);
  });

  it(`interrupts ${provider} and rejects overlapping and late messages`, async () => {
    const dir = tempDir();
    const session = await (await prepareIncognitoRuntime(dir))(options);
    await session.send(marker);
    const pending = session.send("wait");
    await expect(session.send("duplicate")).rejects.toThrow("unavailable");
    await new Promise((done) => setImmediate(done));
    await Promise.all([expect(pending).rejects.toThrow("session ended"), session.close(), session.close()]);
    await expect(session.send("late")).rejects.toThrow("unavailable");
    expect(await readdir(dir)).toEqual([]);
  });

  it(`redacts ${provider} errors and cleans up after a failed turn`, async () => {
    const dir = tempDir();
    const session = await (await prepareIncognitoRuntime(dir))(options);
    await expect(session.send("fail")).rejects.toThrow(/^Incognito session ended\.$/);
    expect(await readdir(dir)).toEqual([]);
    await expect(session.send("late")).rejects.toThrow("unavailable");
  });
}

it("refuses a persistent Codex thread before sending any content", async () => {
  server.handle("thread/start", () => ({ thread: { id: "persistent", path: "history.jsonl" } }));
  const session = await (await prepareIncognitoRuntime(tempDir()))({ provider: "codex", model: "test" });
  await expect(session.send(marker)).rejects.toThrow("session ended");
  expect(server.count("turn/start")).toBe(0);
  expect(server.closed).toBe(true);
});

it("discards orphan state on restart without opening a provider or recovering a turn", async () => {
  const dir = tempDir();
  const open = await prepareIncognitoRuntime(dir);
  await open({ provider: "claude", model: "test" });
  await writeFile(join(dir, (await readdir(dir))[0], "attachment"), marker);
  await prepareIncognitoRuntime(dir);
  expect(await readdir(dir)).toEqual([]);
  expect(query).not.toHaveBeenCalled();
  expect(processTransport).not.toHaveBeenCalled();
});

it("does not fall back to a personal profile without an isolated login", async () => {
  vi.stubEnv("ANTHROPIC_API_KEY", undefined);
  vi.stubEnv("OPENAI_API_KEY", undefined);
  const dir = tempDir();
  const open = await prepareIncognitoRuntime(dir);
  for (const provider of ["claude", "codex"] as const) {
    await expect(open({ provider, model: "test" })).rejects.toThrow("API key");
  }
  expect(await readdir(dir)).toEqual([]);
});
