// Reads the Claude Code sessions the user started outside Nimis, and copies one for a thread to resume
// (see ../sessionImport.ts). Transcripts are other programs' files: they can be large, cut short or
// malformed, and nothing here writes to one.

import { forkSession, listSessions } from "@anthropic-ai/claude-agent-sdk";
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { ImportedMessage } from "@shared/types";
import { realPath } from "../git";
import { isAlive } from "../relaunch";
import { homeSessions, projectFolders } from "./homeSessions";
import { claudeRecord, isObj, type Obj } from "./events";

/** A session as the list shows it. */
export interface FoundSession {
  id: string;
  title: string;
  updatedAt: number;
  bytes: number;
  /** A running Claude Code has it open. */
  open: boolean;
}

export interface SessionHistory {
  messages: { at: number; message: ImportedMessage }[];
  /** Earlier messages were left out, for size or because the transcript is damaged. */
  cut: boolean;
  /** The model that wrote the last reply. */
  model: string | null;
  /** The last message read, where the copy ends. */
  last: string;
}

/** The most messages kept in a thread's timeline, and how much text in all and in each part. */
export const HISTORY_LIMITS = { messages: 5000, chars: 4_000_000, text: 40_000 };

const str = (v: unknown) => (typeof v === "string" && v ? v : null);

const DEFAULT_HOME = () => join(homedir(), ".claude");
const configDir = () => process.env.CLAUDE_CONFIG_DIR || DEFAULT_HOME();
/** The folder Claude Code keeps its sessions under, as Nimis was started. */
export const claudeHomeDir = configDir;

/** The sessions started in exactly this folder that `claude --resume` offers there: none an SDK, such as Nimis, started. */
export async function findClaudeSessions(folder: string, open: Set<string>): Promise<FoundSession[]> {
  const sessions = await listSessions({ dir: folder, includeWorktrees: false, includeProgrammatic: false });
  // Folders whose names differ only in punctuation share a transcript folder.
  return sessions.filter((s) => !s.archived && (!s.cwd || realPath(s.cwd) === realPath(folder))).map((s) => ({
    id: s.sessionId, title: plainTitle(s.summary), updatedAt: s.lastModified, bytes: s.fileSize ?? 0, open: open.has(s.sessionId),
  }));
}

function plainTitle(text: string): string {
  return text.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, 200) || "Untitled session";
}

/** The sessions running Claude Codes have open, as they record themselves. Only a hint: that format isn't documented. */
export async function openSessions(): Promise<Set<string>> {
  const dir = join(configDir(), "sessions");
  const open = new Set<string>();
  for (const name of await readdir(dir).catch(() => [])) {
    if (!/^\d+\.json$/.test(name)) continue;
    try {
      const { pid, sessionId }: Obj = JSON.parse(await readFile(join(dir, name), "utf8"));
      if (typeof pid === "number" && pid > 0 && typeof sessionId === "string" && isAlive(pid)) open.add(sessionId);
    } catch {
      // Not one this version can read.
    }
  }
  return open;
}

/** Copies the session up to the message `last` into a new one of Nimis's own, in the added account's folder `home` if it's there. The original isn't written to, and nothing runs. */
export async function copyClaudeSession(id: string, folder: string, last: string, title?: string, home?: string): Promise<string> {
  return (await forkSession(id, { dir: folder, upToMessageId: last, title, ...(home && { sessionStore: homeSessions(home) }) })).sessionId;
}

/** Where Claude Code keeps the session: in a folder named after the one it was started in. */
async function transcriptPath(id: string, folder: string): Promise<string> {
  const projects = join(configDir(), "projects");
  const key = realPath(folder).normalize("NFC").replace(/[^a-zA-Z0-9]/g, "-");
  for (const name of await projectFolders(projects, key)) {
    const path = join(projects, name, `${id}.jsonl`);
    if (await stat(path).then((s) => s.isFile(), () => false)) return path;
  }
  throw new Error("Claude Code no longer has this session.");
}

/**
 * Whether Claude Code has deleted the session: no folder has its transcript, in any of `homes`, the
 * ones Nimis has run sessions in (CLAUDE_CONFIG_DIR can differ from one start to the next). False when
 * unsure, since the session is then replaced. Every folder counts: a thread's own may be named
 * differently. With `only`, an added account's folder, just that one is looked in.
 */
export function claudeSessionGone(id: string, homes: Iterable<string> = [], only?: string): boolean {
  const all = new Set(only ? [only] : [...homes, configDir()]);
  if (!only && existsSync(join(DEFAULT_HOME(), "projects"))) all.add(DEFAULT_HOME());
  try {
    for (const home of all) {
      const projects = join(home, "projects");
      const folders = readdirSync(projects);
      if (!folders.length) return false;
      for (const name of folders) {
        // Throws for one that can't be looked in, such as a link to a disk that isn't there.
        if (!statSync(join(projects, name)).isDirectory()) continue;
        if (readdirSync(join(projects, name)).includes(`${id}.jsonl`)) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

interface Row {
  parent: string | null;
  at: number;
  messages: ImportedMessage[];
  /** The API message an assistant row is part of: each of its blocks has a row, and parallel calls branch off. */
  reply: string | null;
  model: string | null;
}

/** The conversation as the session has it now, including what came before any compaction, which the SDK's getSessionMessages leaves out. */
export async function readClaudeSession(id: string, folder: string): Promise<SessionHistory> {
  const rows = new Map<string, Row>();
  let last: string | null = null;
  let at = 0;
  const lines = createInterface({ input: createReadStream(await transcriptPath(id, folder), "utf8"), crlfDelay: Infinity });
  for await (const line of lines) {
    // Most of a transcript can be other records, which are only bookkeeping.
    if (!line.includes('"uuid"')) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue; // Cut short, or damaged.
    }
    if (!isObj(row) || row.isSidechain === true) continue;
    const uuid = str(row.uuid);
    if (!uuid || rows.has(uuid)) continue;
    const time = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
    if (Number.isFinite(time)) at = Math.min(time, Date.now());
    const inner = isObj(row.message) ? row.message : {};
    rows.set(uuid, {
      parent: str(row.parentUuid) ?? str(row.logicalParentUuid), at,
      messages: messagesOf(row, inner),
      reply: row.type === "assistant" ? str(inner.id) : null,
      model: row.type === "assistant" && inner.model !== "<synthetic>" ? str(inner.model) : null,
    });
    // A compaction's summary can't end a copy: it would leave out what was kept after it.
    if ((row.type === "user" || row.type === "assistant") && row.isCompactSummary !== true) last = uuid;
  }
  if (!last) throw new Error("There are no messages in this session that Nimis can read.");

  // Back from the last message, so what the user rewound past stays out.
  const chain = new Set<string>();
  let missing = false;
  for (let uuid: string | null = last; uuid && !chain.has(uuid); uuid = rows.get(uuid)!.parent) {
    if (!rows.has(uuid)) {
      missing = true;
      break;
    }
    chain.add(uuid);
  }
  const picked = withParallelCalls(rows, chain);
  const { messages, cut } = newest(picked);
  if (!messages.length) throw new Error("There are no messages in this session that Nimis can read.");
  return { messages, cut: cut || missing, model: picked.findLast((r) => r.model)?.model ?? null, last };
}

/** The rows on the chain, with those that branch off it: parallel tool calls and their results. */
function withParallelCalls(rows: Map<string, Row>, chain: Set<string>): Row[] {
  const replies = new Set<string>();
  for (const uuid of chain) {
    const { reply } = rows.get(uuid)!;
    if (reply) replies.add(reply);
  }
  const calls = new Set<string>();
  const picked: Row[] = [];
  for (const [uuid, row] of rows) {
    const on = chain.has(uuid) || (row.reply !== null && replies.has(row.reply))
      || row.messages.some((m) => m.kind === "tool-results" && m.results.some((r) => calls.has(r.toolId)));
    if (!on) continue;
    picked.push(row);
    for (const m of row.messages) if (m.kind === "reply") for (const b of m.blocks) if (b.type === "tool") calls.add(b.id);
  }
  return picked;
}

function newest(rows: Row[]): Pick<SessionHistory, "messages" | "cut"> {
  const all = rows.flatMap((r) => r.messages.map((message) => ({ at: r.at, message })));
  let chars = 0;
  let start = all.length;
  while (start > 0 && all.length - start < HISTORY_LIMITS.messages) {
    chars += JSON.stringify(all[start - 1]!.message).length;
    if (chars > HISTORY_LIMITS.chars) break;
    start--;
  }
  // A result whose call was left out can't be shown, or checked for what other computers mustn't see.
  const calls = new Set<string>();
  const messages = all.slice(start).flatMap(({ at, message }): SessionHistory["messages"] => {
    if (message.kind === "reply") for (const b of message.blocks) if (b.type === "tool") calls.add(b.id);
    if (message.kind !== "tool-results") return [{ at, message }];
    const results = message.results.filter((r) => calls.has(r.toolId));
    return results.length ? [{ at, message: { ...message, results } }] : [];
  });
  return { messages, cut: start > 0 };
}

/** What the timeline shows of a transcript row: nothing for what Claude Code itself put in the conversation. */
function messagesOf(row: Obj, inner: Obj): ImportedMessage[] {
  if (row.type === "system") {
    if (row.subtype !== "compact_boundary") return [];
    const meta = isObj(row.compactMetadata) ? row.compactMetadata : {};
    const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    return [{ kind: "compacted", auto: meta.trigger === "auto", preTokens: count(meta.preTokens), postTokens: count(meta.postTokens) }];
  }
  if (row.type === "assistant") {
    // What Claude Code writes itself, such as an API error, sent no request.
    const record = claudeRecord({ type: "assistant", message: { content: inner.content, ...(inner.model !== "<synthetic>" && { usage: inner.usage }) } });
    if (record?.kind !== "reply" || !record.blocks.length) return [];
    return [{ kind: "reply", blocks: clip(record.blocks), ...(record.contextTokens !== undefined && { contextTokens: record.contextTokens }) }];
  }
  if (row.type === "attachment") {
    // Typed while Claude was working.
    const sent = isObj(row.attachment) ? row.attachment : {};
    const text = sent.type === "queued_command" && sent.isMeta !== true && byUser(sent.origin) && [undefined, "prompt", "bash"].includes(sent.commandMode as string | undefined)
      ? typed(sent.prompt) : "";
    return text ? [{ kind: "user", text: clip(text) }] : [];
  }
  if (row.type !== "user" || row.isMeta === true || row.isCompactSummary === true || row.isVisibleInTranscriptOnly === true) return [];
  const out: ImportedMessage[] = [];
  const record = claudeRecord({ type: "user", message: { content: inner.content } });
  if (record?.kind === "tool-results") {
    out.push({ kind: "tool-results", results: record.results.map(({ toolId, text, images, isError }) =>
      ({ toolId, text: clip([text, ...(images ?? []).map(() => "[image]")].filter(Boolean).join("\n")), isError })) });
  }
  const text = byUser(row.origin) ? typed(inner.content) : "";
  if (text) out.push({ kind: "user", text: clip(text) });
  return out;
}

/** Whether a message is the user's, not another session's or news of background work. Older transcripts don't say. */
const byUser = (origin: unknown) => !isObj(origin) || origin.kind === undefined || origin.kind === "human";

/** What the user typed, without what Claude Code wraps around commands and adds to messages. */
function typed(content: unknown): string {
  const all = typeof content === "string" ? content : Array.isArray(content)
    ? content.flatMap((b) => (!isObj(b) ? [] : b.type === "text" && typeof b.text === "string" ? [b.text] : b.type === "image" ? ["[image]"] : [])).join("\n")
    : "";
  const text = withoutReminders(all).trim();
  const command = /^<command-(?:name|message)>/.test(text) && /<command-name>\/?([^<]*)<\/command-name>/.exec(text)?.[1];
  if (command) return `/${command} ${tagged(text, "command-args")?.inner ?? ""}`.trim();
  const shell = /^<bash-input>([\s\S]*?)<\/bash-input>/.exec(text)?.[1];
  if (shell) return `! ${shell.trim()}`;
  return /^<(?:local-command-|bash-std|task-notification)|^\[Request interrupted by user(?: for tool use)?\]$/.test(text) ? "" : text;
}

/**
 * The first `<tag>…</tag>` from `from` on. Not a pattern: one would search the rest of the text again for
 * each tag left open, which takes minutes in a long text full of them.
 */
function tagged(text: string, tag: string, from = 0): { start: number; end: number; inner: string } | null {
  const start = text.indexOf(`<${tag}>`, from);
  const close = start < 0 ? -1 : text.indexOf(`</${tag}>`, start);
  return close < 0 ? null : { start, end: close + tag.length + 3, inner: text.slice(start + tag.length + 2, close) };
}

function withoutReminders(text: string): string {
  let kept = "";
  let at = 0;
  for (let found = tagged(text, "system-reminder"); found; found = tagged(text, "system-reminder", at)) {
    kept += text.slice(at, found.start);
    at = found.end;
  }
  return kept + text.slice(at);
}

/** `value` with long text cut, and nesting deeper than anything shown (or SQLite's JSON reader takes) left out. */
function clip<T>(value: T, depth = 0): T {
  if (typeof value === "string") return (value.length > HISTORY_LIMITS.text ? `${value.slice(0, HISTORY_LIMITS.text)}\n… (cut)` : value) as T;
  if (!value || typeof value !== "object") return value;
  if (depth > 20) return "…" as T;
  if (Array.isArray(value)) return value.slice(0, 1000).map((v) => clip(v, depth + 1)) as T;
  return Object.fromEntries(Object.entries(value).slice(0, 1000).map(([k, v]) => [k, clip(v, depth + 1)])) as T;
}
