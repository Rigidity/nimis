import type { ProviderId } from "@shared/providers";
import type { StoredEvent, Thread } from "@shared/types";
import { wordSlug } from "./git";
import { isNimisNote } from "@shared/watchNote";
import { parseSenderNote, STEERING_NOTICE } from "@shared/threadRefs";

/**
 * Thread titles. nimis names a thread from its first message, then again once the first turn shows
 * what the work is, and checks the name now and then as the thread goes on (see titleDue). Each
 * name comes from a separate one-shot call to a small model, never from the thread's own session.
 */

/** The most words, and characters, of the branch name the title model suggests alongside a title. */
export const BRANCH_WORDS = 3;
export const BRANCH_CHARS = 30;

/** Everything the title model sees about a thread, distilled from its stored events. */
export interface TitleContext {
  project: string;
  /** Target word count (the title length setting). */
  maxWords: number;
  branch: string | null;
  currentTitle: string;
  /** Whether the model may answer KEEP to leave the current title as it is. */
  allowKeep: boolean;
  /** The message that started the thread. */
  firstMessage: string;
  /** Later messages, oldest first: what the user asked, and how the agent ended each turn. */
  conversation: { role: "user" | "assistant"; text: string }[];
  /** How many earlier conversation entries didn't fit and were left out. */
  omitted: number;
  filesEdited: string[];
  filesRead: string[];
  commands: string[];
  /** Subagent task descriptions. */
  tasks: string[];
  /** Searches of the code and the web, and pages fetched. */
  lookups: string[];
  /** The latest todo list the agent wrote, if any. */
  todos: { content: string; status: string }[];
  /** Other tools used (MCP tools, for example), by name. */
  otherTools: string[];
  /** The issues, PRs and tickets the thread implements, like a PR it opened: "ref: title". */
  implementing: string[];
}

/** The title model's raw reply, which parseTitleReply turns into a title, and what the call cost. */
export interface TitleReply {
  text: string;
  /** At API list prices, as the provider reports it; null if it didn't. On a plan it counts toward plan usage. */
  costUsd: number | null;
}

/** Writes a title with `model` (the utility model setting), a fast and cheap one, good enough for a few words. */
export interface Titler {
  /** Optional isolated one-shot call, absent in the scripted sandbox. */
  complete?(system: string, prompt: string, signal: AbortSignal, model: { provider: ProviderId; model: string }): Promise<TitleReply>;
  generate(context: TitleContext, signal: AbortSignal, model: { provider: ProviderId; model: string }): Promise<TitleReply>;
}

/** The title model's instructions, for titles targeting `maxWords` words. */
export function titleSystemPrompt(maxWords: number): string {
  const words = maxWords <= 2 ? "1 or 2 words" : `2 to ${maxWords} words`;
  return `You name threads in a desktop app where each thread is a coding agent session (Claude Code or another) working on a software task in a git repository. The name is shown in a narrow sidebar, so it must say at a glance what the thread is for.

Rules for the name:
- Aim for ${words}, in sentence case (capitalise only the first word and proper nouns or identifiers). Shorter is better: drop articles, filler and anything the reader can infer.
- Write a self-contained name within ${TITLE_CHARS} characters. Rephrase to fit, or use a few extra words to finish the thought. Never stop mid-phrase. Prefer "Hands-free summary playback" over "Why hands-free summaries play when".
- Name the task or goal, not the activity: "Fix login redirect loop", not "Debugging session" or "Working on auth".
- Be specific. Use the feature, component, file, error or concept the work is about, taken from the request and from what the agent actually did. Code identifiers may keep their own casing.
- Start with a verb when the thread is changing something ("Add", "Fix", "Refactor", "Speed up"), or use a noun phrase when it's a question or an investigation ("Why CI fails on Windows").
- The conversation is in order, so the end shows what the thread is doing now. If the recent messages are mostly about a different task than the first one, the thread has moved on: name the current task. A brief detour that the thread then returned from doesn't count.
- Don't mention the project name, the branch, the agent, "thread" or "task". No quotes, emoji, or trailing punctuation.
- Don't put issue, PR or ticket numbers in the name ("#154", "PR 1607", "CLD-1234", "owner/repo#12"): say what the work is instead, from the request, the agent's work or the titles under <implementing>. Only when nothing at all says what the work is about (a bare "look at #42" and no more) may the name use the number, as in "Look at issue #42".

Also suggest a git branch name for the work: 1 to ${BRANCH_WORDS} lowercase words joined by hyphens, at most ${BRANCH_CHARS} characters, naming the core of the task even more tersely than the name ("fix-login-loop", "titler-length"). No prefix, slashes or issue numbers unless the user gave one.

Reply in exactly this format, with nothing else:
NOW: <one sentence on what the thread is working on now, judged mostly from its latest messages>
NAME: <the name>
BRANCH: <the branch name>`;
}

const TITLE_CHARS = 80;
const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

// Match lowercase standalone connectors so identifiers like "send-to" and "project A" survive.
const dangling = /(?:(?:^| )(?:a|an|the|to|in|on|by|at|across|when|while|because|if|and|or|of|for|from|with|without|into|between|through|after|before|during|using|via))+[.!?]*$/u;

function withoutDanglingWords(text: string): string {
  // These prepositions also complete common verbs.
  if (/\b(?:log|logged|sign|signed|check|checked|opt|opted|zoom) in[.!?]*$/iu.test(text)) return text;
  if (/(?:^(?:turn|switch) .+|\b(?:turn|switch|log|sign|carry|move|always)) on[.!?]*$/iu.test(text)) return text;
  return text.replace(dangling, "");
}

/** Suggestions and replacements must stand on their own. Never manufacture a shorter name. */
export function fitTitle(raw: string): string | null {
  const text = raw.trim().replace(/\s+/gu, " ");
  if (!text || text.length > TITLE_CHARS || withoutDanglingWords(text) !== text || /(?:…|\.{2,}|[,;:]|\s[-–—])$/u.test(text)) return null;
  return text;
}

/** A prompt may be all we have. Prefer a sentence, then a clearly marked excerpt. */
export function promptTitle(prompt: string): string {
  const body = (parseSenderNote(prompt)?.text || prompt).trim();
  const lines = body
    .replace(/^(?:hi|hello|hey|please help|can you help)[.!?]\s+(?=\S)/iu, "")
    .replace(/^\d+[.)]\s+(?=\S)/u, "")
    .split("\n", 2);
  const sentence = (line: string) => line.trim().replace(/\s+/gu, " ").split(/(?<=[.!?])(?<!\b(?:vs|e\.g|i\.e)\.) /iu, 1)[0];
  let first = sentence(lines[0]);
  // On a wrapped line, even "Switch … on" may introduce a platform or device.
  if (first.length <= TITLE_CHARS && lines[1]?.trim() && dangling.test(first)) {
    first += " " + sentence(lines[1]);
  }
  if (first.length <= TITLE_CHARS) return withoutDanglingWords(first) || first;
  const space = first.lastIndexOf(" ", TITLE_CHARS - 1);
  if (space > first.indexOf(" ")) {
    const excerpt = withoutDanglingWords(first.slice(0, space));
    if (excerpt) return excerpt + "…";
  }
  // Keep useful context even for oversized identifiers, without splitting a grapheme.
  let prefix = "";
  for (const { segment } of graphemes.segment(first)) {
    if (prefix.length + segment.length >= TITLE_CHARS) break;
    prefix += segment;
  }
  return prefix + "…";
}

/** Tools that change a file, and the input field holding its path. */
const EDIT_TOOLS: Record<string, string> = { Edit: "file_path", MultiEdit: "file_path", Write: "file_path", NotebookEdit: "notebook_path" };

const LIMITS = {
  firstMessage: 3000,
  userMessage: 800,
  assistantMessage: 600,
  /** Total characters of conversation after the first message, filled from the most recent back. */
  conversation: 6000,
  filesEdited: 30,
  filesRead: 15,
  commands: 15,
  command: 160,
  tasks: 10,
  task: 160,
  lookups: 10,
  lookup: 120,
  todos: 20,
  todo: 160,
};

export function truncate(text: string, max: number): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

/** Appends `item`, moving it to the end if it's already there, so lists end with the most recent. */
function pushRecent(list: string[], item: string): void {
  const i = list.indexOf(item);
  if (i >= 0) list.splice(i, 1);
  list.push(item);
}


/** Distills a thread's stored events into what the title model needs. */
export function buildTitleContext(
  thread: Thread,
  projectName: string,
  events: StoredEvent[],
  allowKeep: boolean,
  maxWords: number,
): TitleContext {
  const roots = [thread.worktreePath, thread.cwd].filter((p): p is string => !!p).map((p) => p.replace(/\/+$/, "") + "/");
  const relative = (path: string) => {
    const root = roots.find((r) => path.startsWith(r));
    return root ? path.slice(root.length) : path;
  };
  const str = (v: unknown) => (typeof v === "string" ? v : "");

  const ctx: TitleContext = {
    project: projectName,
    maxWords,
    branch: thread.branch,
    currentTitle: thread.title,
    allowKeep,
    firstMessage: "",
    conversation: [],
    omitted: 0,
    filesEdited: [],
    filesRead: [],
    commands: [],
    tasks: [],
    lookups: [],
    todos: [],
    otherTools: [],
    implementing: (thread.links ?? []).filter((l) => l.role === "implementing").map((l) => (l.title ? `${l.ref}: ${l.title}` : l.ref)),
  };

  /** Every entry after the first message; trimmed to the budget below. */
  const entries: TitleContext["conversation"] = [];
  /** The last thing the agent said in the current turn; a turn's final text usually sums it up. */
  let lastAssistant: string | null = null;
  const endTurn = () => {
    if (lastAssistant) entries.push({ role: "assistant", text: truncate(lastAssistant, LIMITS.assistantMessage) });
    lastAssistant = null;
  };

  for (const { event } of events) {
    if (event.kind === "user") {
      endTurn();
      // nimis's own notes (PR activity, news of watched threads) say nothing of what the thread is about.
      if (ctx.firstMessage && isNimisNote(event.text)) continue;
      if (!ctx.firstMessage) ctx.firstMessage = truncate(event.text, LIMITS.firstMessage);
      else entries.push({ role: "user", text: truncate(event.text, LIMITS.userMessage) });
      continue;
    }
    // Sub-agents' own steps are detail; the Task that started them is recorded below.
    if (event.kind !== "reply" || event.agent) continue;
    for (const block of event.blocks) {
      if (block.type === "text" && block.text.trim()) lastAssistant = block.text;
      if (block.type !== "tool" || !block.name) continue;
      const input = (block.input ?? {}) as Record<string, unknown>;
      const name = block.name;
      if (EDIT_TOOLS[name]) {
        const path = str(input[EDIT_TOOLS[name]]);
        if (path) pushRecent(ctx.filesEdited, relative(path));
      } else if (name === "Read") {
        const path = str(input.file_path);
        if (path) pushRecent(ctx.filesRead, relative(path));
      } else if (name === "Bash") {
        const command = str(input.command).split("\n")[0];
        if (command) pushRecent(ctx.commands, truncate(command, LIMITS.command));
      } else if (name === "Task" || name === "Agent") {
        const description = str(input.description) || str(input.prompt);
        if (description) pushRecent(ctx.tasks, truncate(description, LIMITS.task));
      } else if (name === "Grep" || name === "Glob") {
        const pattern = str(input.pattern);
        if (pattern) pushRecent(ctx.lookups, `${name.toLowerCase()} ${truncate(pattern, LIMITS.lookup)}`);
      } else if (name === "WebSearch") {
        const q = str(input.query);
        if (q) pushRecent(ctx.lookups, `web search: ${truncate(q, LIMITS.lookup)}`);
      } else if (name === "WebFetch") {
        const url = str(input.url);
        if (url) pushRecent(ctx.lookups, `fetched ${truncate(url, LIMITS.lookup)}`);
      } else if (name === "TodoWrite") {
        const todos = Array.isArray(input.todos) ? (input.todos as { content?: unknown; status?: unknown }[]) : [];
        ctx.todos = todos
          .filter((t) => typeof t.content === "string")
          .slice(0, LIMITS.todos)
          .map((t) => ({ content: truncate(String(t.content), LIMITS.todo), status: String(t.status ?? "pending") }));
      } else if (!ctx.otherTools.includes(name)) {
        ctx.otherTools.push(name);
      }
    }
  }
  endTurn();

  // Keep the most recent conversation that fits; the first message is always there.
  let budget = LIMITS.conversation;
  let start = entries.length;
  while (start > 0 && budget - entries[start - 1].text.length >= 0) {
    budget -= entries[start - 1].text.length;
    start--;
  }
  ctx.conversation = entries.slice(start);
  ctx.omitted = start;

  ctx.filesEdited = ctx.filesEdited.slice(-LIMITS.filesEdited);
  ctx.filesRead = ctx.filesRead.slice(-LIMITS.filesRead);
  ctx.commands = ctx.commands.slice(-LIMITS.commands);
  ctx.tasks = ctx.tasks.slice(-LIMITS.tasks);
  ctx.lookups = ctx.lookups.slice(-LIMITS.lookups);
  return ctx;
}

/** The user-turn prompt for the title model. */
export function renderTitlePrompt(ctx: TitleContext): string {
  const parts: string[] = [];
  const section = (tag: string, body: string) => parts.push(`<${tag}>\n${body}\n</${tag}>`);
  const list = (items: string[]) => items.map((i) => `- ${i}`).join("\n");

  section("project", ctx.branch ? `${ctx.project} (branch ${ctx.branch})` : ctx.project);
  section("first_message", ctx.firstMessage);
  if (ctx.conversation.length) {
    const lines = ctx.conversation.map((m) => `[${m.role === "user" ? "User" : "Agent"}] ${m.text}`);
    if (ctx.omitted) lines.unshift(`(${ctx.omitted} earlier messages left out)`);
    section("later_conversation", lines.join("\n\n"));
  }
  if (ctx.todos.length) section("todo_list", list(ctx.todos.map((t) => `[${t.status}] ${t.content}`)));
  if (ctx.filesEdited.length) section("files_changed", list(ctx.filesEdited));
  if (ctx.filesRead.length) section("files_read", list(ctx.filesRead));
  if (ctx.commands.length) section("commands_run", list(ctx.commands));
  if (ctx.tasks.length) section("subagent_tasks", list(ctx.tasks));
  if (ctx.lookups.length) section("searches", list(ctx.lookups));
  if (ctx.otherTools.length) section("other_tools_used", ctx.otherTools.join(", "));
  if (ctx.implementing.length) section("implementing", list(ctx.implementing));

  parts.push(
    ctx.allowKeep
      ? `The thread is currently named "${ctx.currentTitle}". Compare it with your NOW line. If it still describes that and is concise and complete, keep it: don't reword it for style or swap in synonyms, since the user is used to it. If NOW is a different task, or the name is wrong, misleading, too long, or has an issue, PR or ticket number in it that what the thread shows makes unnecessary, replace it. To keep it, write NAME: KEEP (and still give a BRANCH line).`
      : "Name the thread.",
  );
  return parts.join("\n\n");
}

/**
 * Turns the model's reply into a title: its NAME line, or its first line if it left the format out.
 * Returns null for KEEP (or the current title again), and throws when there's no usable title.
 */
export function parseTitleReply(reply: string, currentTitle: string): string | null {
  const lines = reply
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const named = lines.find((l) => /^name\s*:/i.test(l));
  const line = named ?? lines.find((l) => !/^(now|branch)\s*:/i.test(l));
  if (!line) throw new Error("The title model gave an empty reply.");
  const title = line
    .replace(/^(title|name)\s*:\s*/i, "")
    .replace(/^["'`*_“‘]+|["'`*_”’]+$/g, "")
    .replace(/(?<!\.)[.!。]$/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!title) throw new Error("The title model gave an empty reply.");
  if (/^keep$/i.test(title) || title === currentTitle) return null;
  return title;
}

/** The branch name from the model's BRANCH line, made safe for git, or null if it gave none. */
export function parseBranchReply(reply: string): string | null {
  const line = reply
    .split("\n")
    .map((l) => l.trim())
    .find((l) => /^branch\s*:/i.test(l));
  const raw = line?.replace(/^branch\s*:\s*/i, "") ?? "";
  // Slashes become hyphens: the branch prefix is the user's to set.
  return /[a-z0-9]/i.test(raw) ? wordSlug(raw, { maxChars: BRANCH_CHARS }) : null;
}

/** The fewest words a follow-up needs to count as asking for new work (see asksForWork). */
const SCOPE_MIN_WORDS = 4;

/**
 * Whether a follow-up message may change what the thread is working on, so its title is checked
 * again after the turn. Acknowledgements ("yes", "go ahead"), slash commands and nimis's own notes
 * (watch news, CI reports) don't; anything longer may, and the title model keeps the title if it
 * still fits.
 */
export function asksForWork(text: string): boolean {
  if (isNimisNote(text)) return false;
  const message = parseSenderNote(text)?.text ?? text;
  const body = (message.startsWith(STEERING_NOTICE) ? message.slice(STEERING_NOTICE.length) : message).trim();
  if (body.startsWith("/")) return false;
  return body.split(/\s+/u).filter((w) => /[\p{L}\p{N}]/u.test(w)).length >= SCOPE_MIN_WORDS;
}

/**
 * Whether to name a thread (again), given how many of the user's messages have been answered. A new
 * thread is named from its first message, named again after the first turn (when the work is
 * clearer), and then checked at 3, 6, 12, 24… messages. A failed attempt counts, so a failing title
 * model isn't run after every turn.
 */
export function titleDue(thread: Pick<Thread, "titleSource" | "titledAtTurn">, turns: number): boolean {
  if (thread.titleSource === "user") return false;
  if (turns === 0) return thread.titleSource === "prompt";
  if (thread.titledAtTurn < 1) return true;
  let next = 3;
  while (next <= thread.titledAtTurn) next *= 2;
  return turns >= next;
}
