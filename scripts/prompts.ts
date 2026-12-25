// Development only. Render public builders with fixed data, without starting sessions or opening a store.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ASSISTANT_BRIEFING, HISTORICAL_BRIEFINGS, lookupAgent } from "../src/main/assistant";
import { preferenceContext } from "../src/main/assistantPreferences";
import type { Backend } from "../src/main/backend";
import { briefingContext } from "../src/main/briefing";
import type { BrowserHost } from "../src/main/browser";
import { ManagedAccounts } from "../src/main/managedAccounts";
import { browserTools } from "../src/main/browserTools";
import { restatement } from "../src/main/codex/runner";
import type { Store } from "../src/main/db";
import { memoryNote } from "../src/main/commandMemory";
import { slotGrantedNote } from "../src/main/mcpSlots";
import { nimisMcp } from "../src/main/mcp";
import { memoryContext } from "../src/main/memory";
import { deliveryLines, observeRepo } from "../src/main/proactive";
import { LEFTOVER_NOTE, lostTasksNote, relaunchedNote, RESUME_NUDGE } from "../src/main/resume";
import { compactionSeed, continueConversation, handoffSeed, lostSessionSeed, providerSeed, rollbackNote, toolHistory, upgradeSeed, workState } from "../src/main/rotation";
import { sessionPrompt, type AgentTool } from "../src/main/runner";
import { sidePrompt } from "../src/main/sideChat";
import { slotFreedNote, SLOTS_RESUME_NOTE } from "../src/main/slots";
import { renderTitlePrompt, threadSections, TITLE_PROMPT } from "../src/main/titler";
import { COMMIT_PR_PROMPT, commitPrInput } from "../src/main/commitPr";
import { watchLine, type WatchNews } from "../src/main/watches";
import { BRIEFINGS } from "../src/renderer/src/scheduleDraft";
import { SPOKEN_BRIEF_PROMPT } from "../src/shared/brief";
import { HEADLINE_PROMPT } from "../src/shared/headline";
import { handoffInNote, handoffOutNote, historicalReviewPushMessages, prActivityMessage, reviewPushMessage } from "../src/shared/notices";
import { inputInstructions } from "../src/main/codex/questions";
import { questionGuidance, questionsChanged } from "../src/shared/questionGuidance";
import { DISMISSED_BY_THREAD, DISMISSED_MESSAGE } from "../src/shared/questions";
import { withSenderNote } from "../src/shared/threadRefs";
import type { Thread, ThreadLink } from "../src/shared/types";
import { frameWatchNote } from "../src/shared/watchNote";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (path: string) => readFileSync(resolve(root, path), "utf8").replaceAll("\r\n", "\n");
const link = (path: string) => `[\`${path}\`](${path})`;

// Quote prose so it wraps on narrow screens. Keep Markdown in the prompts literal.
function quote(text: string) {
  const lines = text.trim().split("\n");
  return lines.map((line, i) => {
    const literal = line.replace(/([\\`*<>[\]#|~])/g, "\\$1").replace(/^( *)-/, "$1\\-").replaceAll("https:", "https\\:");
    return literal ? "> " + literal + (lines[i + 1] ? "\\" : "") : ">";
  }).join("\n");
}

// Keep the two long instruction blocks easy to discuss one sentence at a time.
function numbered(prefix: string, text: string) {
  let n = 0;
  return text.trim().split("\n").flatMap(line => {
    if (!line) return [];
    if (line.startsWith("## ")) return ["#### " + line.slice(3)];
    return line.split(/(?<=\.) +/).map(part => `**${prefix}${++n}** ${part}`);
  }).join("\n\n");
}

// Include hints in nested arrays, alternatives and objects, not just top-level fields.
function toolEntry(tool: AgentTool) {
  const hints: string[] = [];
  function visit(schema: unknown, path: string[]) {
    if (!schema || typeof schema !== "object") return;
    for (const [key, value] of Object.entries(schema)) {
      if (key === "description" && typeof value === "string") {
        hints.push(`- \`${path.join(".")}\` — ${value}`);
      } else {
        visit(value, key === "properties" ? path : [...path, key]);
      }
    }
  }
  visit(z.toJSONSchema(z.object(tool.shape)), []);
  return [`### ${tool.name}`, tool.description, hints.join("\n")].filter(Boolean).join("\n\n");
}

// Inline templates live inside dispatch logic. Keep the source, including conditional branches.
export function inlinePrompts(path: string, source: string) {
  const entries: string[] = [];
  let title = "";
  const body: string[] = [];
  for (const line of source.split("\n")) {
    const start = line.trim().match(/^\/\/ @prompt (.+)$/);
    if (start) {
      if (title) throw new Error(`Nested prompt in ${path}: ${title}`);
      title = start[1];
    } else if (line.trim() === "// @endprompt") {
      if (!title || !body.join("").trim()) throw new Error(`Empty or unmatched prompt in ${path}`);
      const indent = Math.min(...body.filter(l => l.trim()).map(l => l.length - l.trimStart().length));
      entries.push(`### ${title}\n\n${link(path)}\n\n~~~~ts\n${body.map(l => l.slice(indent)).join("\n")}\n~~~~`);
      body.length = 0;
      title = "";
    } else if (title) body.push(line);
  }
  if (title) throw new Error(`Unclosed prompt in ${path}: ${title}`);
  return entries;
}

// Exercise the same activity formatter as the assistant without polling a repository.
function githubUpdates() {
  const repo = "owner/repo";
  const item = (number: number) => ({ repo, number, title: "<title>", author: "<author>", url: null, createdAt: 1 });
  const main = { branch: "main", oid: "abcdef0", checks: "passing" as const, failed: [], running: 0 };
  const sources = { ci: true, assigned: true, issues: true, reviewRequests: true, newPrs: true, prCommits: "all" as const };
  const changes = observeRepo(repo, {
    ci: { outcome: "passing", oid: null }, assigned: [], issuesSince: 0, reviewRequests: [], prsSince: 0, heads: { 5: "before" },
  }, {
    main: { ...main, checks: "failing", failed: [{ name: "<check>", url: null, summary: null }] },
    issues: [item(1)], newPrs: [{ ...item(2), draft: true }], prs: [{ ...item(5), head: "<head>" }],
  }, { assigned: [item(3)], reviewRequests: [item(4)] }, sources, "viewer", new Set(), 1);
  const recovery = observeRepo(repo, changes.memory, { main, issues: [], newPrs: [], prs: [] },
    { assigned: [], reviewRequests: [] }, sources, "viewer", new Set(), 2);
  return deliveryLines({ items: [...changes.items, ...recovery.items], dropped: 2, sent: [] }).join("\n");
}

export function renderPrompts(): string {
  const sections = new Map<string, string[]>();
  function section(name: string) {
    const entries: string[] = [];
    sections.set(name, entries);
    return entries;
  }
  function entry(title: string, source: string, ...texts: string[]) {
    return [`### ${title}`, link("src/" + source + ".ts"), ...texts.map(quote)].join("\n\n");
  }

  // Registration only. Include optional tools and retain any differences between roles or modes.
  const descriptions = new Set<string>();
  const instructions = new Set<string>();
  for (const assistant of [false, true]) for (const buildSlots of [null, 2]) for (const beads of [null, "read", "write"]) {
    const backend = { getThread: () => ({ assistant }), getSettings: () => ({ buildSlots }), beadAccess: () => ({ beads }) };
    const server = nimisMcp(backend as unknown as Backend, "thread").server();
    instructions.add(server.instructions);
    for (const tool of server.tools) descriptions.add(toolEntry(tool));
  }
  const linked = new ManagedAccounts(() => false).server(() => undefined);
  const browser = browserTools("thread", "project", {} as BrowserHost, () => "project");
  const shared = section("Shared");
  const worker = { assistant: false, cwd: "<worktree>", branch: "<branch>", forkedFrom: null };
  shared.push("### Nimis tools", link("src/main/mcp.ts"), ...[...instructions].map(text => numbered("A", text)));
  shared.push(entry("Ordinary session", "main/runner", sessionPrompt(worker)));
  shared.push(entry("Asking on the dashboard (Settings → General → Questions)", "shared/questionGuidance", questionGuidance("dashboard", false)));
  shared.push(entry("Deciding cheap ones for now", "shared/questionGuidance", questionGuidance("decide", false)));
  shared.push(entry("Asking setting changed", "shared/questionGuidance", questionsChanged("ask", false), questionsChanged("ask", false, inputInstructions("ask"))));
  shared.push(entry("Linked MCP", "main/managedAccounts", linked.instructions));
  shared.push(entry("Browser", "main/browserTools", browser.instructions));
  shared.push(entry("Fork", "main/runner", sessionPrompt({ ...worker, forkedFrom: {
    cwds: ["<parent folder>"], threadId: "thread", seq: 1, sessionId: "session", messageUuid: "message", commit: "abcdef0", files: ["<attached files>/folder/file"],
  } })));
  shared.push(entry("Codex instruction replacement", "main/codex/runner", restatement("<current instructions>")));
  shared.push(entry("Dismissed questions", "shared/questions", DISMISSED_MESSAGE, DISMISSED_BY_THREAD));

  const assistant = section("Assistant");
  const instructionsForAssistant = sessionPrompt({ ...worker, assistant: true });
  assistant.push("### Coordination", link("src/main/assistant.ts"), numbered("B",
    instructionsForAssistant.replace(sessionPrompt(worker) + "\n\n", "").replaceAll(",\n", ", ")));
  assistant.push(entry("Asking on the dashboard, as assistants do by default", "shared/questionGuidance", questionGuidance("decide", true).replace(questionGuidance("decide", false) + "\n\n", "")));
  assistant.push(entry("New assistant home", "main/assistant", ASSISTANT_BRIEFING));
  const lookup = lookupAgent("model");
  assistant.push(entry("Claude lookup agent", "main/assistant", lookup.description, lookup.prompt));
  const owner = { id: "assistant", assistant: true, assistantId: "project", projectId: "project", cwd: "<home>" } as Thread;
  const store = {
    getValue: () => ({ revision: 1, items: [] }),
    getAssistantThread: () => owner,
    getAssistantHome: () => ({ id: owner.projectId, assistant: true, path: owner.cwd }),
    assistantKey: (key: string) => key,
  } as unknown as Store;
  assistant.push(entry("Preferences", "main/assistantPreferences", preferenceContext(store, owner.projectId)!));
  const memory = memoryContext(store, owner)!;
  store.getValue = () => { throw new Error(); };
  assistant.push(entry("Memory and read failure", "main/memory", memory, memoryContext(store, owner)!));

  const sessions = section("Sessions");
  sessions.push(entry("Sender suffix", "shared/threadRefs", withSenderNote("<message>", "<sender>")));
  sessions.push(entry("Manual handoff", "shared/notices", handoffOutNote("<model>"), handoffInNote([]),
    handoffInNote([{ id: "<id>", title: "<title>", project: "<project>", status: "<status>" }], false, ["owner/repo@main"])));
  sessions.push(entry("Rotation and compaction", "main/rotation",
    continueConversation(handoffSeed(75, "<recent>", "<earlier>"), [], "<message>", true), handoffSeed(75, ""), compactionSeed("<history>")));
  const moved = { cwd: "<folder>", branch: "<branch>" };
  sessions.push(entry("Rolled back", "main/rotation", rollbackNote(["<commit>"], ["<file>"])));
  sessions.push(entry("Side chat question", "main/sideChat", sidePrompt({ cwd: "<folder>", status: "running" }, [{ question: "<earlier question>", answer: "<earlier answer>" }], "<question>"), sidePrompt({ cwd: "<folder>", status: "awaiting-approval" }, [], "<question>"), sidePrompt({ cwd: "<folder>", status: "idle" }, [], "<question>")));
  sessions.push(entry("Provider switch", "main/rotation", providerSeed("claude", "codex", workState(moved, null, ["<commit>"]), "<recent>", "<earlier>")));
  sessions.push(entry("Lost session", "main/rotation", lostSessionSeed(workState(moved, null, []), "<recent>", "<earlier>")));
  sessions.push(entry("Codex tool handoff", "main/rotation",
    toolHistory("<recent>", "<earlier>", false), toolHistory("<recent>", "<earlier>", true)));
  sessions.push(entry("Restart and surviving process", "main/resume", RESUME_NUDGE, LEFTOVER_NOTE));
  const lost = [{ id: "<id>", description: "<description>" }];
  sessions.push(entry("Lost background work", "main/resume", lostTasksNote(lost, true), lostTasksNote(lost, false)));
  sessions.push(entry("Build slots after restart", "main/slots", SLOTS_RESUME_NOTE));
  sessions.push(entry("Build slot granted", "main/mcpSlots", slotGrantedNote(3, 12)));
  sessions.push(entry("Build slot freed", "main/slots", slotFreedNote("1a2b3c4d")));
  const command = { threadId: "<id>", limits: { soft: 9 * 1024 ** 3, hard: 14.4 * 1024 ** 3 } };
  const ended = { ...command, action: "ended" as const, bytes: 15.2 * 1024 ** 3, largest: { name: "<process>", pid: 1234, bytes: 14.8 * 1024 ** 3 } };
  sessions.push(entry("Command ended for its memory", "main/commandMemory", memoryNote(ended), memoryNote(ended, true)));
  sessions.push(entry("Command paused while memory is short", "main/commandMemory", memoryNote({ ...command, action: "paused", bytes: 10.1 * 1024 ** 3, largest: { name: "<process>", pid: 1234, bytes: 9.8 * 1024 ** 3 } })));
  const relaunch = { label: "<build>", log: "<log>", id: "id", threadId: "thread" };
  sessions.push(entry("Relaunch and fallback", "main/resume", relaunchedNote(relaunch, false), relaunchedNote({ ...relaunch, automatic: true, warning: "<warning>" }, false), relaunchedNote(relaunch, true)));

  const automation = section("Automation");
  automation.push(entry("GitHub updates", "main/proactive", githubUpdates()));
  const ref = "owner/repo#1";
  const failed = [{ name: "<check>", summary: "<summary>", url: null }];
  const activity = { failed, newThreads: 2, changesRequested: true, conflicts: true };
  const head = "<head>";
  const news: WatchNews[] = [
    { kind: "finished", lastReply: "<reply>".padEnd(301, " ") }, { kind: "failed", error: "<error>" }, { kind: "stopped" },
    { kind: "approval", approvalId: "<id>", toolName: "<tool>", input: {} },
    { kind: "question", approvalId: "<id>", question: "<question>" },
    { kind: "pr-ci", ref, head }, { kind: "pr-review", ref, head },
    { kind: "pr", ref, change: "stalled" }, { kind: "pr", ref, change: "conflicts" },
    { kind: "pr", ref, change: "merged" }, { kind: "pr", ref, change: "closed" },
  ];
  const pull: ThreadLink = {
    id: "link", threadId: "<id>", source: "auto", createdAt: 0, updatedAt: 1, state: "open",
    kind: "github-pr", role: "implementing", ref, title: null, url: null,
    pr: { head, checks: "failing", failed, running: 0, review: "changes-requested", unresolved: 1, conflicts: true },
  };
  const lines = news.map(item => watchLine({ id: "<id>", title: "<thread>", links: [pull] }, item, "<project>"));
  automation.push(entry("Watch updates", "main/watches", frameWatchNote(lines)));
  automation.push(entry("PR activity and push review", "shared/notices", prActivityMessage("owner/repo", 1, activity), reviewPushMessage(["<push>"])));
  for (const draft of BRIEFINGS) automation.push(entry(draft.name, "renderer/src/scheduleDraft", draft.prompt));
  const thread = { id: "<id>", title: "<title>", links: [] as Thread["links"], updatedAt: 1, settledAt: null, snoozedUntil: null, attentionAt: null };
  const threads = [
    { ...thread, status: "awaiting-approval" },
    { ...thread, status: "error", attentionAt: 1, error: "<error>" },
    { ...thread, status: "idle", attentionAt: 1, headline: { seq: 1, source: "rule", text: "<reply>" } },
    { ...thread, status: "running", links: [pull] },
  ] as Thread[];
  const context = { projectName: "<project>", now: 3600000, time: () => "<time>" };
  automation.push(entry("Briefing windows and GitHub freshness", "main/briefing",
    ...[null, 0, context.now, undefined].map(checkedAt => briefingContext({ ...context, threads: checkedAt === null ? threads : [], since: checkedAt === null ? null : 0,
      github: { unavailable: checkedAt === undefined, checkedAt: checkedAt ?? null } }))));

  const utilities = section("Utilities");
  const title = { project: "<project>", currentTitle: "<title>", branch: "<branch>", firstMessage: "<message>",
    conversation: [{ role: "assistant" as const, text: "<reply>" }], omitted: 1, filesEdited: ["<edit>"], filesRead: ["<read>"],
    commands: ["<command>"], tasks: ["<task>"], lookups: ["<lookup>"], todos: [{ content: "<todo>", status: "<status>" }],
    otherTools: ["<tool>"], implementing: ["<issue>"] };
  utilities.push(entry("Title and branch", "main/titler", TITLE_PROMPT,
    renderTitlePrompt({ ...title, allowKeep: true }), renderTitlePrompt({ ...title, allowKeep: false })));
  utilities.push(entry("Commit & PR", "main/commitPr", COMMIT_PR_PROMPT,
    commitPrInput(threadSections({ ...title, allowKeep: false }).join("\n\n"), "<changes>", "<template>", "<instructions>")));
  utilities.push(entry("Spoken summary", "shared/brief", SPOKEN_BRIEF_PROMPT));
  utilities.push(entry("Headline", "shared/headline", HEADLINE_PROMPT));

  const inline = section("Inline messages");
  const files = readdirSync(resolve(root, "src"), { recursive: true, withFileTypes: true })
    .filter(file => file.isFile() && /\.tsx?$/.test(file.name) && !file.name.endsWith(".test.ts"))
    .map(file => relative(root, resolve(file.parentPath, file.name)).replaceAll("\\", "/")).sort();
  for (const path of files) inline.push(...inlinePrompts(path, read(path)));

  const tools = section("Tools");
  tools.push("Union of assistant and worker tools, including optional Beads and build slots. Identical descriptions appear once. " +
    link("src/main/mcp.ts") + " · " + link("src/main/browserTools.ts") + " · " + link("src/main/managedAccounts.ts"));
  tools.push(...[...descriptions, ...browser.tools.map(toolEntry), ...linked.tools.map(toolEntry)].sort());

  const repository = section("Repository");
  for (const path of ["AGENTS.md", "CLAUDE.md", "MCP-PARITY.md", ".claude/skills/review-loop/SKILL.md",
    ".claude/skills/review-loop/references/reviewer-brief.md", "src/main/mcpQueue.md"]) {
    repository.push(`### ${link(path)}\n\n~~~~markdown\n${read(path).trim()}\n~~~~`);
  }
  const legacy = section("Historical");
  legacy.push("For upgrades and recognition of older messages. These are separate from current session defaults.");
  legacy.push("Older database migrations also preserve notices for retired goals and holds in " + link("src/main/db.ts") + ". These migration records are excluded.");
  legacy.push(entry("Earlier assistant homes", "main/assistant", ...HISTORICAL_BRIEFINGS));
  legacy.push(entry("Retired tracking tools", "main/rotation", upgradeSeed("<recent>")));
  legacy.push(entry("Previous manual handoff", "shared/notices", handoffInNote([], true)));
  legacy.push(entry("Earlier GitHub notices", "shared/notices", prActivityMessage("owner/repo", 1, activity, true), ...historicalReviewPushMessages(["<push>"])));

  // Keep the frequently reviewed instructions ahead of the tool reference.
  const order = [...sections.keys()];
  return [
    "# Nimis prompts",
    "Generated by " + link("scripts/prompts.ts") + ". Edit the linked sources and run `npm run prompts`. The test suite checks this copy.",
    "Claude and Codex receive shared instructions plus role and session context. Examples use placeholders and synthetic data. Cite a label such as **A7** or a tool and field such as `send_message.delivery` when reviewing this revision. " +
    "Inline messages show conditional source. Tool availability depends on settings. Personal content, provider defaults and general errors are excluded.",
    order.map(name => `[${name}](#${name.toLowerCase().replaceAll(" ", "-")})`).join(" · "),
    ...order.map(name => [`## ${name}`, ...sections.get(name)!].join("\n\n")),
  ].join("\n\n") + "\n";
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) writeFileSync(resolve(root, "PROMPTS.md"), renderPrompts());
