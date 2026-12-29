import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { claudeHome } from "../test/claudeSessions";
import { tempDir } from "../test/helpers";

const readers = vi.hoisted(() => ({ claude: vi.fn(async (..._args: unknown[]) => null), codex: vi.fn(async (..._args: unknown[]) => null), claudeWho: vi.fn(async (..._args: unknown[]) => "claude's"), codexWho: vi.fn(async (..._args: unknown[]) => "codex's") }));
vi.mock("./claude/usageReader", () => ({ readClaudeUsage: readers.claude, readClaudeSignIn: readers.claudeWho }));
vi.mock("./codex/usageReader", () => ({ readCodexUsage: readers.codex, readCodexSignIn: readers.codexWho }));
const sessions = vi.hoisted(() => ({ fork: vi.fn(async (..._args: unknown[]) => "copy"), codex: vi.fn(async (..._args: unknown[]) => null), claude: vi.fn(async (..._args: unknown[]) => null) }));
vi.mock("./codex/runner", async (original) => ({ ...(await original<typeof import("./codex/runner")>()), forkCodexSession: sessions.fork, readCodexTranscript: sessions.codex }));
vi.mock("./claude/runner", async (original) => ({ ...(await original<typeof import("./claude/runner")>()), readClaudeTranscript: sessions.claude }));

// The test setup file already loaded the real modules through the test helpers.
vi.resetModules();
const { checkSignIn, forkSessionAt, readPlanUsage, readTranscript } = await import("./providers");
const { REAL_BACKEND_OPTIONS } = await import("./backendService");

describe("readPlanUsage", () => {
  it("reads each provider's usage with its own reader", async () => {
    const signal = new AbortController().signal;
    await readPlanUsage("claude", signal);
    expect(readers.claude).toHaveBeenLastCalledWith(signal, undefined);
    expect(readers.codex).not.toHaveBeenCalled();
    await readPlanUsage("codex", signal);
    expect(readers.codex).toHaveBeenLastCalledWith(signal, undefined, undefined);
    const login = { key: "claude:work", provider: "claude", label: "Work", home: "/work", identity: { user: "u", workspace: null } } as const;
    await readPlanUsage("claude", signal, login);
    expect(readers.claude).toHaveBeenLastCalledWith(signal, login);
    await readPlanUsage("codex", signal, { ...login, provider: "codex" });
    expect(readers.codex).toHaveBeenLastCalledWith(signal, undefined, expect.objectContaining({ home: "/work" }));
  });

  it("is what the real app reads usage with", () => {
    expect(REAL_BACKEND_OPTIONS.usageReader).toBe(readPlanUsage);
  });
});

it("asks each provider who is signed in to the folder it's given, or to its existing sign-in", async () => {
  const { signal } = new AbortController();
  expect([await checkSignIn("claude", "/work", signal), await checkSignIn("codex", null, signal)]).toEqual(["claude's", "codex's"]);
  expect([readers.claudeWho.mock.calls, readers.codexWho.mock.calls]).toEqual([[["/work", signal]], [[null, signal]]]);
});

it("copies and reads an added account's sessions in its folder", async () => {
  const login = { key: "codex:work", provider: "codex", label: "Work", home: "/work", identity: { user: "u", workspace: null } } as const;
  const at = { sessionId: "s", uuid: "u", codexTurnId: "t" };
  expect(await forkSessionAt("codex", "/repo", at, login)).toBe("copy");
  expect(sessions.fork).toHaveBeenLastCalledWith("/repo", at, undefined, undefined, login);
  const added = claudeHome();
  onTestFinished(() => void vi.unstubAllEnvs());
  claudeHome();
  const folder = tempDir();
  const session = added.write(folder, (s) => { s.user("one"); s.reply("Did one."); });
  const copy = await forkSessionAt("claude", folder, { sessionId: session.id, uuid: session.rows[1].uuid! }, { ...login, key: "claude:work", provider: "claude", home: added.home });
  expect(existsSync(join(added.folder(folder), `${copy}.jsonl`))).toBe(true);
  await readTranscript({ provider: "codex", sessionId: "s", cwd: "/repo" }, "/work");
  expect(sessions.codex).toHaveBeenLastCalledWith("s", "/repo", undefined, undefined, "/work");
  await readTranscript({ provider: "claude", sessionId: "s", cwd: "/repo" }, "/work");
  expect(sessions.claude).toHaveBeenLastCalledWith("s", "/repo", "/work");
});

it("copies a Claude session up to a reply for a rollback, and refuses one it doesn't have", async () => {
  const cwd = realpathSync(tempDir());
  const config = tempDir();
  vi.stubEnv("CLAUDE_CONFIG_DIR", config);
  onTestFinished(() => void vi.unstubAllEnvs());
  const folder = join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(folder, { recursive: true });
  const sessionId = randomUUID();
  const ids = Array.from({ length: 4 }, () => randomUUID());
  const entries = ["one", "Did one.", "two", "Did two."].map((text, i) => ({ type: i % 2 ? "assistant" : "user", uuid: ids[i], parentUuid: ids[i - 1] ?? null, sessionId, cwd, isSidechain: false,
    timestamp: new Date(i).toISOString(), message: i % 2 ? { id: `m${i}`, type: "message", role: "assistant", content: [{ type: "text", text }] } : { role: "user", content: text } }));
  const source = join(folder, `${sessionId}.jsonl`);
  const text = entries.map((e) => JSON.stringify(e) + "\n").join("");
  writeFileSync(source, text);
  const copy = await forkSessionAt("claude", cwd, { sessionId, uuid: ids[1] });
  expect(copy).not.toBe(sessionId);
  const copied = readFileSync(join(folder, `${copy}.jsonl`), "utf8");
  expect(copied).toContain("Did one.");
  expect(copied).not.toContain("two");
  expect(readFileSync(source, "utf8")).toBe(text);
  await expect(forkSessionAt("claude", cwd, { sessionId, uuid: randomUUID() })).rejects.toThrow();
  await expect(forkSessionAt("claude", cwd, { sessionId: randomUUID(), uuid: ids[1] })).rejects.toThrow();
});
