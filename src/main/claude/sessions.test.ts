import { archiveSession } from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ImportedMessage } from "@shared/types";
import { claudeHome, type SessionRows } from "../../test/claudeSessions";
import { tempDir } from "../../test/helpers";
import { claudeSessionGone, copyClaudeSession, findClaudeSessions, HISTORY_LIMITS, openSessions, readClaudeSession } from "./sessions";

let claude: ReturnType<typeof claudeHome>;
let folder: string;
beforeEach(() => {
  claude = claudeHome();
  folder = tempDir();
});
afterEach(() => void vi.unstubAllEnvs());

const chat = (s: SessionRows) => {
  s.user("Water the ferns");
  s.reply("Watered.");
};
/** Each message in short: what was said, or the calls and results. */
const said = (messages: { message: ImportedMessage }[]) => messages.map(({ message: m }) =>
  m.kind === "user" ? `user: ${m.text}` : m.kind === "compacted" ? "compacted"
    : m.kind === "tool-results" ? m.results.map((r) => `result ${r.toolId}: ${r.text}`).join(", ")
    : m.blocks.map((b) => (b.type === "tool" ? `call ${b.id}` : `agent: ${b.text}`)).join(", "));
const found = async () => findClaudeSessions(folder, await openSessions());
/** What the timeline gets, once it's checked to be what the copy a thread resumes has. */
const read = async (build: (s: SessionRows) => void, raw: string[] = []) => {
  const { id } = claude.write(folder, build, { raw });
  const history = await readClaudeSession(id, folder);
  const copy = await copyClaudeSession(id, folder, history.last);
  expect(said((await readClaudeSession(copy, folder)).messages)).toEqual(said(history.messages));
  return history;
};

describe("finding sessions", () => {
  it("lists those started in the folder, with what a running one has open", async () => {
    const open = claude.write(folder, chat);
    const closed = claude.write(folder, (s) => s.user("Rake the\n\nleaves"));
    claude.open(open.id);
    const sessions = await found();
    expect(sessions.map((s) => [s.id, s.title, s.open]).sort()).toEqual([[open.id, "Water the ferns", true], [closed.id, "Rake the leaves", false]].sort());
    expect(sessions.every((s) => s.bytes > 0 && s.updatedAt > 0)).toBe(true);
  });

  it("leaves out archived sessions, ones an SDK started, sub-agents' and those of a folder whose name only looks the same", async () => {
    await archiveSession(claude.write(folder, chat).id, { dir: folder });
    claude.write(folder, chat, { entrypoint: "sdk-ts" });
    claude.write(folder, chat, { isSidechain: true });
    claude.write(folder, chat, { cwd: `${folder}-elsewhere` });
    expect(await found()).toEqual([]);
  });

  it("finds nothing where there's nothing, and takes a dead or unreadable record for closed", async () => {
    expect(await found()).toEqual([]);
    const { id } = claude.write(folder, chat);
    claude.open(id, 2 ** 30);
    writeFileSync(join(claude.home, "sessions", "1.json"), "{");
    expect(await found()).toMatchObject([{ id, open: false }]);
  });
});

it("says a session is gone only when no folder has it, and there are folders to look in", () => {
  const id = randomUUID();
  // Another Claude Code home, or none yet: nothing to go by.
  expect(claudeSessionGone(id)).toBe(false);
  const folder = join(process.env.CLAUDE_CONFIG_DIR!, "projects", "-some-other-folder");
  mkdirSync(folder, { recursive: true });
  expect(claudeSessionGone(id)).toBe(true);
  writeFileSync(join(folder, `${id}.jsonl`), "");
  expect(claudeSessionGone(id)).toBe(false);
});

it("doesn't call a session gone that another home Nimis has used has, or a folder it can't look in may have", () => {
  const id = randomUUID();
  const here = join(process.env.CLAUDE_CONFIG_DIR!, "projects");
  mkdirSync(join(here, "-folder"), { recursive: true });
  writeFileSync(join(here, ".DS_Store"), "");
  const other = tempDir();
  expect(claudeSessionGone(id, [other])).toBe(false);
  mkdirSync(join(other, "projects", "-work"), { recursive: true });
  expect(claudeSessionGone(id, [other])).toBe(true);
  writeFileSync(join(other, "projects", "-work", `${id}.jsonl`), "");
  expect(claudeSessionGone(id, [other])).toBe(false);
  expect(claudeSessionGone(id)).toBe(true);
  symlinkSync(join(here, "not-mounted"), join(here, "-linked"));
  expect(claudeSessionGone(id)).toBe(false);
});

describe("reading a session", () => {
  it("gives the conversation with its times and the model that wrote the last reply", async () => {
    const history = await read((s) => {
      chat(s);
      s.user([{ type: "text", text: "And this?" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }]);
      s.reply([{ type: "thinking", thinking: "Hmm" }, { type: "text", text: "A fern." }], { model: "claude-opus-5-6" });
      s.reply("API error", { model: "<synthetic>" });
    });
    expect(said(history.messages)).toEqual(["user: Water the ferns", "agent: Watered.", "user: And this?\n[image]", "agent: Hmm, agent: A fern.", "agent: API error"]);
    expect(history).toMatchObject({ cut: false, model: "claude-opus-5-6" });
    expect(history.messages[0]!.at).toBe(Date.UTC(2026, 10, 2, 9, 1));
  });

  it("reads a message full of tags left open without searching again from each, which would take minutes", async () => {
    const open = "<system-reminder>".repeat(200_000);
    const { messages } = await read((s) => {
      s.user(`<system-reminder>a</system-reminder>One<system-reminder>b</system-reminder> two ${open}`);
      s.user(`<command-name>/go</command-name>${"<command-args>".repeat(200_000)}`);
    });
    expect(said(messages)[0]).toMatch(/^user: One two <system-reminder>/);
    expect(said(messages)[1]).toBe("user: /go");
  });

  it("keeps parallel calls with all their results", async () => {
    const { messages } = await read((s) => {
      s.user("Look around");
      const a = s.call("t1", "Read", { file_path: "a" }, { id: "m1" });
      const b = s.call("t2", "Read", { file_path: "b" }, { id: "m1" });
      s.result("t1", "one", a);
      s.result("t2", [{ type: "text", text: "two" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }], b);
      s.reply("Done");
    });
    expect(said(messages)).toEqual(["user: Look around", "call t1", "call t2", "result t1: one", "result t2: two\n[image]", "agent: Done"]);
  });

  it("leaves out what the user rewound past", async () => {
    const { messages } = await read((s) => {
      chat(s);
      const { last } = s;
      s.user("Cut them all down");
      s.reply("Cut.");
      s.user("Just trim them", {}, last);
      s.reply("Trimmed.");
    });
    expect(said(messages)).toEqual(["user: Water the ferns", "agent: Watered.", "user: Just trim them", "agent: Trimmed."]);
  });

  it("goes back past a compaction, without the summary", async () => {
    const { messages } = await read((s) => {
      chat(s);
      s.add({ type: "system", subtype: "compact_boundary", logicalParentUuid: s.last, compactMetadata: { trigger: "auto", preTokens: 9000 } }, null);
      s.user("A summary", { isCompactSummary: true, isVisibleInTranscriptOnly: true });
      s.user("Now the moss");
      s.reply("Misted.");
    });
    expect(said(messages)).toEqual(["user: Water the ferns", "agent: Watered.", "compacted", "user: Now the moss", "agent: Misted."]);
    expect(messages[2]!.message).toEqual({ kind: "compacted", auto: true, preTokens: 9000, postTokens: null });
  });

  it("shows commands as they were typed, and none of what Claude Code added", async () => {
    const { messages } = await read((s) => {
      s.user("Caveat", { isMeta: true });
      s.user("<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>");
      s.user("<local-command-stdout>Set model</local-command-stdout>");
      s.user("<bash-input>ls -a</bash-input>");
      s.user("<bash-stdout>.git</bash-stdout><bash-stderr></bash-stderr>");
      s.user("<system-reminder>Be brief</system-reminder>\nPrune it<system-reminder>x</system-reminder>");
      s.user("A background agent finished", { origin: { kind: "task-notification" } });
      s.user("Typed here", { origin: { kind: "human" } });
      s.reply("Pruned.");
    });
    expect(said(messages)).toEqual(["user: /model opus", "user: ! ls -a", "user: Prune it", "user: Typed here", "agent: Pruned."]);
  });

  it("keeps what the user typed while Claude was working, and leaves out interruptions and other messages sent then", async () => {
    const sent = (s: SessionRows, attachment: object) => s.add({ type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", ...attachment } });
    const { messages } = await read((s) => {
      s.user("Trim them all");
      s.call("t1", "Bash", {});
      s.result("t1", "ok");
      sent(s, { prompt: "Not the cactus!", origin: { kind: "human" } });
      sent(s, { prompt: [{ type: "text", text: "Nor the ivy" }] });
      sent(s, { prompt: "Task done", commandMode: "task-notification" });
      sent(s, { prompt: "From elsewhere", origin: { kind: "peer" } });
      sent(s, { prompt: "Added", isMeta: true });
      s.add({ type: "attachment", attachment: { type: "date", prompt: "today" } });
      s.reply("Skipping the cactus.");
      s.user([{ type: "text", text: "[Request interrupted by user]" }]);
      s.user("[Request interrupted by user for tool use]");
    });
    expect(said(messages)).toEqual(["user: Trim them all", "call t1", "result t1: ok", "user: Not the cactus!", "user: Nor the ivy", "agent: Skipping the cactus."]);
  });

  it("keeps sub-agents' messages out, and times no later than now", async () => {
    const { messages } = await read((s) => {
      const asked = s.user("Dig", { timestamp: "2999-01-01T00:00:00.000Z" });
      s.user("Sub-agent's prompt", { isSidechain: true });
      s.reply("Dug.", { parent: asked });
    });
    expect(said(messages)).toEqual(["user: Dig", "agent: Dug."]);
    expect(messages[0]!.at).toBeLessThanOrEqual(Date.now());
  });

  it("shows no compaction that the copy ends before", async () => {
    const { id } = claude.write(folder, (s) => {
      chat(s);
      s.add({ type: "system", subtype: "compact_boundary", logicalParentUuid: s.last, compactMetadata: { trigger: "auto" } }, null);
      s.user("A summary", { isCompactSummary: true, isVisibleInTranscriptOnly: true });
    });
    const { messages, last } = await readClaudeSession(id, folder);
    const copy = await readClaudeSession(await copyClaudeSession(id, folder, last, "Copy"), folder);
    expect(said(messages)).toEqual(["user: Water the ferns", "agent: Watered."]);
    expect(said(copy.messages)).toEqual(said(messages));
  });

  it("notes how big the context was at each reply", async () => {
    const { messages } = await read((s) => {
      s.user("Hi");
      s.add({ type: "assistant", message: { id: "m", model: "claude-haiku-5-5", content: [{ type: "text", text: "Hello" }], usage: { input_tokens: 10, cache_read_input_tokens: 90_000, output_tokens: 5 } } });
    });
    expect(messages[1]!.message).toMatchObject({ kind: "reply", contextTokens: expect.any(Number) });
  });

  it("reads what it can of a damaged transcript, and says the start is missing", async () => {
    const { messages, cut } = await read((s) => {
      s.user("Orphan", {}, "00000000-0000-4000-8000-000000000000");
      s.add({ type: "assistant", message: "nonsense" });
      s.add({ type: "user", message: { content: [7, { type: "text" }] }, timestamp: "never" });
      s.reply("Still here.");
    }, ["not json", "[]", "null", '{"uuid":', '{"uuid":"x"}', "\u0000\u0000"]);
    expect(said(messages)).toEqual(["user: Orphan", "agent: Still here."]);
    expect(cut).toBe(true);
  });

  it("ends when a transcript's messages follow each other in a circle", async () => {
    const { messages } = await read((s) => {
      s.user("Round");
      s.reply("And round");
      s.all[0]!.parentUuid = s.last;
    });
    expect(said(messages)).toEqual(["user: Round", "agent: And round"]);
  });

  it("refuses one with no messages, or that's gone", async () => {
    await expect(read(() => {}, ['{"type":"summary"}'])).rejects.toThrow("no messages");
    await expect(readClaudeSession("00000000-0000-4000-8000-000000000000", folder)).rejects.toThrow("no longer has this session");
  });

  it("keeps the newest messages of a long session, and cuts long or deep ones", async () => {
    const long = await read((s) => {
      for (let i = 0; i < HISTORY_LIMITS.messages + 10; i++) s.user(`n${i}`);
    });
    expect(long).toMatchObject({ cut: true });
    expect(long.messages).toHaveLength(HISTORY_LIMITS.messages);
    expect(said(long.messages)[0]).toBe("user: n10");

    let deep: unknown = "end";
    for (let i = 0; i < 1500; i++) deep = { deep };
    const { messages } = await read((s) => {
      s.user("x".repeat(HISTORY_LIMITS.text + 1));
      s.call("t1", "Odd", deep);
    });
    expect((messages[0]!.message as { text: string }).text).toHaveLength(HISTORY_LIMITS.text + "\n… (cut)".length);
    expect(JSON.stringify(messages[1]).length).toBeLessThan(1000);
  });

  it("leaves out a result whose call is missing or was cut", async () => {
    const { messages, cut } = await read((s) => {
      s.call("t1", "Read", {});
      s.result("t1", "early");
      s.result("t9", "stray");
      for (let i = 0; i < HISTORY_LIMITS.messages - 2; i++) s.user(`n${i}`);
    });
    expect(cut).toBe(true);
    expect(said(messages)[0]).toBe("user: n0");
  });

  it("keeps the newest messages within the size limit", async () => {
    const text = "y".repeat(HISTORY_LIMITS.text);
    const count = Math.ceil(HISTORY_LIMITS.chars / text.length) + 5;
    const { messages, cut } = await read((s) => {
      for (let i = 0; i < count; i++) s.user(text);
    });
    expect(cut).toBe(true);
    expect(messages.length).toBeLessThan(count);
    expect(JSON.stringify(messages.map((m) => m.message)).length).toBeLessThan(HISTORY_LIMITS.chars * 1.01);
  });
});

it("copies a session under a new ID, leaving the original's file alone", async () => {
  const { id, path } = claude.write(folder, chat, { raw: ['{"cut sho'] });
  const before = { bytes: readFileSync(path, "utf8"), mtime: statSync(path).mtimeMs };
  const { last } = await readClaudeSession(id, folder);
  await copyClaudeSession(id, folder, last, "First");
  expect({ bytes: readFileSync(path, "utf8"), mtime: statSync(path).mtimeMs }).toEqual(before);
  // What a terminal adds after it was read isn't in the timeline, so it isn't in the copy either.
  appendFileSync(path, `\n${JSON.stringify({ type: "user", uuid: randomUUID(), parentUuid: last, sessionId: id, cwd: folder, message: { role: "user", content: "Later" } })}\n`);
  const copy = await copyClaudeSession(id, folder, last, "Ferns (Nimis)");
  expect(copy).not.toBe(id);
  expect(said((await readClaudeSession(copy, folder)).messages)).toEqual(["user: Water the ferns", "agent: Watered."]);
  expect((await found()).find((s) => s.id === copy)?.title).toBe("Ferns (Nimis)");
});

it("handles a folder with a very long name, whose transcripts' folder is cut short", async () => {
  const deep = join(folder, "a".repeat(120), "b".repeat(120));
  mkdirSync(deep, { recursive: true });
  const { id } = claude.write(deep, chat);
  expect(await findClaudeSessions(deep, new Set())).toMatchObject([{ id }]);
  const { last, messages } = await readClaudeSession(id, deep);
  expect(messages).toHaveLength(2);
  expect(await copyClaudeSession(id, deep, last, "Copy")).not.toBe(id);
});
