import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { tempDir } from "../test/helpers";

const readers = vi.hoisted(() => ({ claude: vi.fn(async () => null), codex: vi.fn(async () => null) }));
vi.mock("./claude/usageReader", () => ({ readClaudeUsage: readers.claude }));
vi.mock("./codex/usageReader", () => ({ readCodexUsage: readers.codex }));

// The test setup file already loaded the real modules through the test helpers.
vi.resetModules();
const { forkSessionAt, readPlanUsage } = await import("./providers");
const { REAL_BACKEND_OPTIONS } = await import("./backendService");

describe("readPlanUsage", () => {
  it("reads each provider's usage with its own reader", async () => {
    const signal = new AbortController().signal;
    await readPlanUsage("claude", signal);
    expect(readers.claude).toHaveBeenCalledWith(signal);
    expect(readers.codex).not.toHaveBeenCalled();
    await readPlanUsage("codex", signal);
    expect(readers.codex).toHaveBeenCalledWith(signal);
  });

  it("is what the real app reads usage with", () => {
    expect(REAL_BACKEND_OPTIONS.usageReader).toBe(readPlanUsage);
  });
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
