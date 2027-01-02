import { scheduleRequestSchema } from "../scheduleTools";
// Runs a thread's Claude Code session through the Claude Agent SDK.

import {
  createSdkMcpServer,
  getSessionMessages,
  type HookInput,
  type McpSdkServerConfigWithInstance,
  type PermissionResult,
  query,
  type Query,
  type SDKUserMessage,
  type SpawnedProcess,
  type SpawnOptions,
  tool,
} from "@anthropic-ai/claude-agent-sdk";
import { spawn } from "node:child_process";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { asPlainText, withoutMentions } from "@shared/mentions";
import type { EffortLevel, PermissionMode, Thread } from "@shared/types";
import type { ImageMediaType } from "../attachments";
import { outputRead } from "../processOutput";
import type { Transcript } from "../resume";
import { type AgentInput, type AgentRunner, type AgentToolCall, type ApprovalDecision, type InterruptOptions, type RunnerHooks, type SessionThread, sessionServers, sessionPrompt, TURN_BOUND_TOOLS, needsCurrentTurn, helperImages, type SafetyCheck, type ToolServer, type UserOnly } from "../runner";
import { settingsProposal } from "../assistantPreferences";
import { NIMIS_SERVER, strictActions, unsupportedActionField } from "../mcp";
import { settingsChangeRequest } from "../settingsTool";
import { accountEnv } from "../accounts";
import { accountSettings, confirmClaudeAccount } from "./account";
import { liveClaudeEvents } from "./events";
import { hasHooksModule, readAsClaude, type SaidOfItself, wholeDisk } from "./fileAccess";
import { homeSessions } from "./homeSessions";
import { LOOKUP_AGENT, lookupAgent } from "../assistant";

/** A push-based async iterable used as the streaming prompt for a Claude Code session. */
class MessageQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiting: ((r: IteratorResult<SDKUserMessage>) => void) | null = null;
  private closed = false;

  push(item: SDKUserMessage): void {
    if (this.closed) return;
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = null;
      resolve({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  close(): void {
    this.closed = true;
    this.waiting?.({ value: undefined, done: true });
    this.waiting = null;
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => (this.waiting = resolve));
      },
    };
  }
}

/**
 * The transcript keeps the uuid nimis sent with each user message. It's read as a chain from the
 * latest message back, which stops at a compaction: the summary that starts the chain stands in for
 * everything before it.
 */
export async function readClaudeTranscript(sessionId: string, cwd: string, home?: string): Promise<Transcript> {
  const received = new Set<string>();
  let compactedAt: number | null = null;
  for (const m of await getSessionMessages(sessionId, { dir: cwd, ...(home && { sessionStore: homeSessions(home) }) })) {
    if (m.type !== "user") continue;
    const row = m as { isCompactSummary?: boolean; timestamp?: string };
    // The chain starts at the latest compaction's summary. Without a time, count it as recent.
    if (row.isCompactSummary) compactedAt = row.timestamp ? Date.parse(row.timestamp) : Date.now();
    else received.add(m.uuid);
  }
  return { received, compactedAt };
}

/**
 * The fields the SDK passes to canUseTool at run time but leaves out of its CanUseTool type (sdk.mjs
 * copies them from the control request; sdk.d.ts documents them there as decision_reason_type,
 * decision_reason_code, requires_user_interaction and ask_rule_source).
 */
interface AskDetails {
  decisionReason?: string;
  decisionReasonType?: string;
  decisionReasonCode?: string;
  requiresUserInteraction?: boolean;
  matchedAskRule?: unknown;
  askRuleSource?: string;
  autoModeUnchecked?: boolean;
  toolWarning?: string;
  mcpServer?: { name: string; source: string };
}

function sandboxAsk(options: AskDetails) {
  return options.decisionReasonType === "sandboxOverride" || options.decisionReasonType === "workingDir"
    || options.decisionReasonCode === "outside_reads_blocked";
}

/**
 * Whether only the user should answer this ask (see RunnerHooks.requestApproval's userOnly), and why.
 * "rule" when one of the user's own ask rules or PreToolUse hooks asked for it: a watching thread may
 * allow those when the user asked it to (answer_approval's userRequested). Managed settings and
 * calls needing the user in person stay protected even alongside sandbox checks. A hook that asks
 * alongside another ask can't be seen: the SDK doesn't pass on hook_asked. AskUserQuestion always needs
 * user interaction, since its card is where it's answered; answering it is what a watching thread's
 * answer_question is for, so that alone doesn't make it the user's. A rule's ask also hides any safety check
 * it took the place of, so a removal, an indirect command or a write to a protected path stays true
 * (mayHideCheck).
 */
export function forUserOnly(toolName: string, options: AskDetails, input: Record<string, unknown> = {}, safety = safetyCheckOf(options)): UserOnly {
  if (sandboxAsk(options)) {
    return safety !== "sandbox";
  }
  // A safety check (or a compound command's nested one) stays the user's even when one of their ask rules
  // matched the call too; without a rule, safetyCheckOf reports it instead.
  const rule = options.matchedAskRule !== undefined || options.askRuleSource !== undefined;
  const check = options.decisionReasonType === "safetyCheck" || options.decisionReasonCode === "wide_removal" ||
    (options.decisionReasonType === "subcommandResults" && !!options.decisionReason?.trim());
  // Only the SDK server we registered can claim a Nimis exemption. Older CLIs without
  // provenance, provider warnings and unfamiliar safety codes must still prompt.
  if (toolName.startsWith(`mcp__${NIMIS_SERVER}__`) && (options.mcpServer?.source !== "sdk" ||
    options.mcpServer.name !== NIMIS_SERVER || options.autoModeUnchecked || options.toolWarning || (check && !safety))) return true;
  if (rule && check) return true;
  if (options.decisionReasonCode === "org_ask_ceiling") return true;
  if (options.askRuleSource === "policySettings" || ruleSource(options.matchedAskRule) === "policySettings") return true;
  if (!!options.requiresUserInteraction && toolName !== "AskUserQuestion") return true;
  if (!rule && options.decisionReasonType !== "rule" && options.decisionReasonType !== "hook") return false;
  // An ask rule names only the first rule that matched and hides any safety check its ask took the place
  // of, so a call that could have tripped one stays the user's.
  return mayHideCheck(toolName, input) ? true : "rule";
}

const SHELLS = new Set(["Bash", "PowerShell", "Monitor"]);
const WRITERS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
// The files and folders Claude Code's protected-path check guards: its own, git's, editors', shells' and
// package managers' configuration (Claude Code 0.3.354), plus .ssh. LEFTHOOK covers lefthook's many names;
// lefthook.yml is also here for its short name (see SHORT_STEMS).
const PROTECTED_NAMES = new Set([".gitconfig", ".gitmodules", ".bashrc", ".bash_profile", ".zshrc", ".zprofile", ".profile", ".zshenv",
  ".zlogin", ".zlogout", ".bash_login", ".bash_aliases", ".bash_logout", ".envrc", ".ripgreprc", ".mcp.json", ".claude.json", ".npmrc",
  ".yarnrc", ".yarnrc.yml", ".pnpmfile.cjs", ".pnpmfile.mjs", "bunfig.toml", ".bunfig.toml", ".bazelrc", ".bazelversion", ".bazeliskrc",
  ".pre-commit-config.yaml", ".pre-commit-config.yml", "prek.toml", "lefthook.yml", "gradle-wrapper.properties",
  "maven-wrapper.properties", ".devcontainer.json", "pyrightconfig.json",
  ".git", ".vscode", ".idea", ".claude", ".husky", ".cargo", ".devcontainer", ".yarn", ".mvn", ".claude-science", ".ssh"]);
const LEFTHOOK = /^\.?lefthook(-local)?\.(ya?ml|toml|jsonc?)$/;
const PROTECTED_NESTED = [".config/git", ".docker/config.json", ".docker/contexts", ".docker/cli-plugins"];
// Each as a whole path, so .config/github-copilot isn't .config/git.
const NESTED = PROTECTED_NESTED.map(nested => new RegExp(`${nested.replace(/\./g, "\\.")}(?![\\w.~-])`));
// Protected names without their dot, for spotting 8.3 short names such as CLAUDE~1 or .GIT~1.
const SHORT_STEMS = [...PROTECTED_NAMES, ".config", ".docker"].map(name => name.replace(/^\./, "").replace(/[^a-z0-9_-]/g, ""));
// Removal commands, any of which might be a wide removal Claude Code would otherwise have flagged, and
// commands whose inner command Claude Code checks but a rule's ask may stand in for.
// A quote counts only around the whole word ('rm' -rf), not at the start of quoted text ("Unlink it").
const REMOVAL = /(^|[\s;&|(`$\\/])(?:(['"])(rm|rmdir|unlink|shred|srm|trash|remove-item|ri|del|erase|rd)\2|(rm|rmdir|unlink|shred|srm|trash|remove-item|ri|del|erase|rd))(?=[\s;&|)'"]|$)|\s-delete\b|\bgit\s+clean\b/i;
// Each pattern is linear (no nested repetition), since this runs on the main process for every rule's ask.
const INDIRECT = [
  /(^|[\s;&|(`$\\/])(eval|source|xargs|invoke-expression|iex)(\s|$)/i,
  // watch runs its argument as a command, but only where it is the command, not npm run watch.
  /(^|[;&|(`\n{]|\$\()\s*((sudo|env|nohup|time|exec|command|nice|then|do)\s+)*watch\s/i,
  // Shells and runners given a command string, whatever options come first: sh -o x -c, su root -c,
  // flock -n f -c, pwsh -NoProfile -Command, cmd /s /c.
  /(^|[\s;&|(`$\\/])((ba|z|da|k|fi|t?c|a)?sh|su|runuser|script|flock)(\s[^;&|\n]*?)?\s-\w*c\w*\b/i,
  // A script piped or fed to a shell.
  /(\||<<<?|<)\s*((sudo|env)\s+)*((ba|z|da|k|fi|t?c|a)?sh|pwsh|powershell)\b|\b((ba|z|da|k|fi|t?c|a)?sh)\s*(<|-s\b)/i,
  /(^|[\s;&|(`$\\/])(pwsh|powershell)(\.exe)?(\s[^;&|\n]*?)?\s-(c|e)\w*\b/i,
  /\bcmd(\.exe)?(\s[^;&|\n]*?)?\s?\/[ckr]\b/i,
  // Quote-split words such as r''m.
  /\w['"]{2}\w/,
];

// Folded the way Claude Code compares paths: case, compatibility forms, dotless i, long s and invisible
// characters that some filesystems ignore.
function fold(text: string): string {
  return text.normalize("NFKC").replace(/[‌-‏‪-‮⁪-⁯﻿]/g, "")
    .replace(/ı/g, "i").replace(/ſ/g, "s").replace(/\\/g, "/").toLowerCase();
}

function touchesProtected(text: string): boolean {
  const folded = fold(text);
  // Device and UNC prefixes reach a path in disguise.
  if (/\/\/[.?]\//.test(folded)) return true;
  // Nested paths, also with ./ and ../ segments and trailing dots and spaces taken out. (Short names such
  // as CONFIG~1 are caught per segment below.)
  let tidy = folded.replace(/(^|\/)\.(?=\/)/g, "$1").replace(/\/+/g, "/").replace(/\.+(?=\/)/g, (dots, at: number, all: string) => at > 0 && !"/.".includes(all[at - 1]) ? "" : dots);
  for (let last = ""; last !== tidy;) [last, tidy] = [tidy, tidy.replace(/(^|[/\s])(?!\.\.\/)[^/\s]+\/\.\.\//, "$1")];
  if (NESTED.some(nested => nested.test(folded) || nested.test(tidy))) return true;
  return folded.split(/[/\s"'=<>;&|(),`:]+/).some(raw => {
    // Trailing dots and spaces are dropped by Windows, so .claude. is .claude.
    const part = raw.replace(/^~(?=\.)/, "").replace(/[. ]+$/, "");
    if (PROTECTED_NAMES.has(part) || LEFTHOOK.test(part) || part.startsWith(".pnp.")) return true;
    const short = /^\.?([a-z0-9_-]{1,6})~\d+/.exec(part);
    return !!short && SHORT_STEMS.some(stem => stem.startsWith(short[1]));
  });
}

// The real path of a file or its deepest existing folder, since Claude Code checks where a write lands.
// A link whose target doesn't exist yet, such as one to a git hook, counts as where it points.
function landsAt(path: string, depth = 0): string | null {
  if (depth > 8) return null;
  for (let at = path; ; at = dirname(at)) {
    try { return join(realpathSync(at), relative(at, path)); } catch { /* not there yet, or a dangling link */ }
    try {
      if (lstatSync(at).isSymbolicLink()) return landsAt(join(resolve(realpathSync(dirname(at)), readlinkSync(at)), relative(at, path)), depth + 1);
    } catch { /* not there */ }
    if (dirname(at) === at) return null;
  }
}

// Longer commands and paths stay the user's, which also bounds the time these checks take.
const LONGEST = 4000;
const LONGEST_PATH = 1024;

/** Whether an ask-rule call could also be one of Claude Code's safety checks, which the rule's ask hides. */
export function mayHideCheck(toolName: string, input: Record<string, unknown>): boolean {
  if (SHELLS.has(toolName)) {
    const command = typeof input.command === "string" ? input.command : "";
    if (command.length > LONGEST) return true;
    return REMOVAL.test(command) || INDIRECT.some(pattern => pattern.test(command)) || touchesProtected(command);
  }
  if (WRITERS.has(toolName)) {
    const path = input.file_path ?? input.notebook_path;
    if (typeof path !== "string" || path.length > LONGEST_PATH || touchesProtected(path)) return true;
    const real = isAbsolute(path) ? landsAt(path) : null;
    return real === null || touchesProtected(real);
  }
  return false;
}

function ruleSource(rule: unknown): unknown {
  return typeof rule === "object" && rule !== null ? (rule as { source?: unknown }).source : undefined;
}

/**
 * Identify isolated safety and sandbox requests. Compound commands report a nested safety
 * check through subcommandResults with a warning. Rules and in-person asks take precedence.
 */
export function safetyCheckOf(options: AskDetails): SafetyCheck | null {
  if (options.requiresUserInteraction || options.matchedAskRule !== undefined || options.askRuleSource !== undefined) return null;
  if (options.decisionReasonType === "hook" || options.decisionReasonType === "rule" || options.decisionReasonCode === "org_ask_ceiling") return null;
  if (sandboxAsk(options)) return "sandbox";
  const isCheck =
    options.decisionReasonType === "safetyCheck" || (options.decisionReasonType === "subcommandResults" && !!options.decisionReason?.trim());
  if (!isCheck) return null;
  if (options.decisionReasonCode === undefined) return "check";
  return options.decisionReasonCode === "wide_removal" ? "wide-removal" : null;
}

/**
 * Owns one live Claude Code session for a thread. The session stays open between turns,
 * so follow-up messages go to the same process; after an app restart the thread resumes
 * from its stored session id.
 */
export class ClaudeRunner implements AgentRunner {
  previewInput: string | null = null;
  private queue = new MessageQueue();
  private q: Query;
  private stopped = false;
  /** Set by a turn's end, when Claude Code says no background work or scheduled wakeup is left. */
  canClose = false;
  private exited: Promise<void>;
  private readonly said: SaidOfItself = { mode: null, codedHooks: null, asAgent: null };
  private wholeDisk: (cwd: string) => Query;
  /** The end of what Claude Code wrote to stderr, for the error if it exits with one. */
  private stderr: StderrTail = { tail: "" };
  /** The messages sent, by uuid: whether Claude Code has taken it, and how it was interrupted before that. */
  private sent = new Map<string, { taken: boolean; steered: boolean; interrupted?: InterruptOptions }>();

  constructor(thread: SessionThread, hooks: RunnerHooks) {
    // A fork's first session continues its parent's, cut off after the reply it was forked from, as a
    // session of its own (whose transcript is kept under the fork's folder); later ones resume that.
    const fork = !thread.sessionId && !hooks.freshSession ? thread.forkedFrom : null;
    const prompt = sessionPrompt(thread);
    const addNote = {
      hooks: [async (input: HookInput) => {
        if (input.hook_event_name !== "PostToolUse" && input.hook_event_name !== "PostToolUseFailure") return {};
        // Claude Code may say nowhere else that a command went on in the background.
        const response = input.hook_event_name === "PostToolUse" ? (input.tool_response as { backgroundTaskId?: unknown } | null) : null;
        const additionalContext = hooks.note?.(input.agent_id, { id: input.tool_use_id, background: !!response?.backgroundTaskId, ms: input.duration_ms });
        return additionalContext ? { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext } } : {};
      }],
    };
    const { account } = hooks;
    // On an added account nothing is sent until the session says it's signed in as that account.
    let confirmed!: () => void;
    const ready = new Promise<void>((resolve) => (confirmed = resolve));
    const { queue } = this;
    async function* confirmedOnly() {
      await ready;
      yield* queue;
    }
    // Started by nimis rather than the SDK, in a process group of its own and recorded, so it and
    // what it runs are stopped with nimis (see sessionProcesses.ts).
    const spawn = (stderr: StderrTail) => (options: SpawnOptions) =>
      spawnClaudeCode({ ...options, env: { ...options.env, ...hooks.env, ...accountEnv(account) } }, stderr, hooks.track);
    this.wholeDisk = (cwd) => query({ prompt: silent(), options: wholeDisk({ cwd, settings: accountSettings(account), spawnClaudeCodeProcess: spawn({ tail: "" }) }) });
    const q = query({
      prompt: account ? confirmedOnly() : this.queue,
      options: {
        cwd: thread.cwd,
        resume: thread.sessionId ?? fork?.sessionId ?? undefined,
        ...(fork && { forkSession: true, resumeSessionAt: fork.messageUuid }),
        model: thread.model ?? undefined,
        permissionMode: thread.permissionMode,
        effort: thread.effort,
        ...(account && { settings: accountSettings(account) }),
        // Lets the user switch a live session into bypass mode later; it does not enable it.
        allowDangerouslySkipPermissions: true,
        // The assistant is told how it works, and a fork, whose conversation is full of its parent's paths, where it works now.
        systemPrompt: { type: "preset", preset: "claude_code", append: prompt },
        tools: { type: "preset", preset: "claude_code" },
        // Stream text as it is written; the backend relays it without storing it.
        includePartialMessages: true,
        promptSuggestions: !!hooks.suggestReplies,
        // nimis's tools, and the browser's when the host has one; calls to them go through canUseTool like any other tool's.
        mcpServers: Object.fromEntries(sessionServers(hooks).map((server) => [server.name, mcpServer(server)])),
        // The assistant's helper for quick read-only lookups, on the utility model.
        ...(hooks.lookupModel && { agents: { [LOOKUP_AGENT]: lookupAgent(hooks.lookupModel) } }),
        // Sub-agents' text and thinking too, not only their tool calls, so their whole chat can be shown.
        forwardSubagentText: true,
        // Subagents share the MCP server. Bypass and allow rules can skip canUseTool.
        hooks: {
          // A turn that's interrupted or fails ends without this.
          Stop: [{
            hooks: [async input => {
              // Versions that don't say leave these out.
              if (input.hook_event_name === "Stop") this.canClose = input.background_tasks?.length === 0 && input.session_crons?.length === 0;
              return {};
            }],
          }],
          // Only hooks are told which agent the session itself runs as. Before each prompt is soon enough.
          UserPromptSubmit: [{
            hooks: [async input => {
              if (!input.agent_id) this.said.asAgent = !!input.agent_type;
              return {};
            }],
          }],
          PostToolUse: [addNote],
          PostToolUseFailure: [addNote],
          PreToolUse: [{
            matcher: `^mcp__nimis__(${TURN_BOUND_TOOLS.join("|")}|${strictActions.join("|")}|create_schedule|update_schedule|change_settings)$`,
            hooks: [async input => {
              if (input.hook_event_name !== "PreToolUse") return {};
              const name = input.tool_name.replace(/^mcp__nimis__/, "");
              // Check before the SDK can strip unsupported top-level fields.
              const invalidSchedule = scheduleRequestSchema(name)?.safeParse(input.tool_input).success === false;
              const invalid = name === "propose_assistant_settings" && !settingsProposal.safeParse(input.tool_input).success;
              const invalidSettings = name === "change_settings" && !settingsChangeRequest.safeParse(input.tool_input).success;
              const unsupported = unsupportedActionField(name, input.tool_input);
              if (!unsupported && !invalidSchedule && !invalid && !invalidSettings && (input.agent_id === undefined || !needsCurrentTurn(name, input.tool_input))) return {};
              return {
                hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  permissionDecision: "deny",
                  // @prompt Claude subagent delivery restriction
                  permissionDecisionReason: unsupported ? "Unsupported field. Check the tool arguments."
                    : invalidSchedule ? "Invalid schedule request. Check the destination inside input."
                    : invalid ? "Provide one supported assistant settings change."
                    : invalidSettings ? "Change only the settings change_settings lists. The usage stop and relaunch policy stay in Settings."
                    : `Only the main agent can request this action for the current turn.${helperImages(name)}`,
                  // @endprompt
                },
              };
            }],
          }],
        },
        spawnClaudeCodeProcess: spawn(this.stderr),
        canUseTool: (toolName, input, options) => {
          const { signal, decisionReason, toolUseID, agentID } = options;
          const safety = safetyCheckOf(options);
          const userOnly = forUserOnly(toolName, options, input, safety);
          return hooks.requestApproval(toolName, input, toolUseID, decisionReason, signal, agentID, safety, userOnly).then(toPermissionResult);
        },
      },
    });
    this.q = q;
    let refused: Error | null = null;
    if (account) {
      confirmClaudeAccount(q, account, true).then(confirmed, (err: unknown) => {
        if (this.stopped) return;
        refused = err instanceof Error ? err : new Error(String(err));
        this.queue.close();
        q.close();
      });
    }

    this.exited = (async () => {
      try {
        const claudeEvents = liveClaudeEvents(uuid => this.sent.has(uuid), uuid => { this.previewInput = uuid; });
        for await (const message of q) {
          for (const event of claudeEvents(message)) hooks.onEvent(event);
          this.noteTaken(message);
          if (message.type === "system" && "permissionMode" in message && message.permissionMode) this.said.mode = message.permissionMode;
          if (message.type === "system" && message.subtype === "init") this.said.codedHooks ||= message.plugins.some(hasHooksModule);
        }
        const error = refused && (await withStderr(refused, this.stderr));
        hooks.onExit(this.stopped ? null : error);
      } catch (err) {
        const error = this.stopped ? null : await withStderr(refused ?? (err instanceof Error ? err : new Error(String(err))), this.stderr);
        // It can also be stopped during that wait.
        hooks.onExit(this.stopped ? null : error);
      }
    })();
  }

  async composerCommands() {
    // Leave CLI-only and session/permission controls to Nimis. The SDK
    // includes user, plugin and project commands in this live catalog.
    return (await this.q.supportedCommands())
      .filter(c => !c.builtin || c.name === "context")
      .map(({ name, description, argumentHint }) => ({ name, description, argumentHint }));
  }

  send(input: AgentInput, uuid: string, priority?: "next"): void {
    this.canClose = false;
    this.sent.set(uuid, { taken: false, steered: priority === "next" });
    this.queue.push({
      type: "user",
      message: { role: "user", content: claudeContent(plainInput(input)) },
      parent_tool_use_id: null,
      uuid: uuid as SDKUserMessage["uuid"],
      ...(priority ? { priority } : {}),
    });
  }

  async interrupt(options: InterruptOptions = {}): Promise<void> {
    this.canClose = false;
    // An interrupt can overtake a message still on its way (while Claude Code starts, for one), which
    // would then run as if nothing had stopped it. It's interrupted again once it arrives.
    for (const message of this.sent.values()) {
      if (!message.taken && !(options.keepUnread && message.steered)) message.interrupted = options;
    }
    await this.interruptSession(options);
  }

  private async interruptSession({ keepUnread }: InterruptOptions): Promise<void> {
    // The SDK takes this option and Claude Code advertises it (interrupt_cancel_queued_v1), but
    // Query's type leaves it out. Without it, a message in Claude Code's queue runs after the interrupt.
    const q = this.q as { interrupt(options?: { cancelQueued: boolean }): Promise<unknown> };
    await q.interrupt({ cancelQueued: !keepUnread });
  }

  private noteTaken(message: unknown): void {
    const { type, command_uuid: uuid, state } = message as { type?: unknown; command_uuid?: unknown; state?: unknown };
    const sent = type === "command_lifecycle" && typeof uuid === "string" ? this.sent.get(uuid) : undefined;
    if (!sent || sent.taken) return;
    sent.taken = true;
    if (sent.interrupted && state !== "cancelled") void this.interruptSession(sent.interrupted).catch(() => {});
  }

  async setPermissionMode(mode: PermissionMode) {
    // The SDK also returns undefined for an unrecognized mode. Never infer success from it.
    // Neither mode can be counted on until it answers.
    this.said.mode = null;
    return (this.said.mode = (await this.q.setPermissionMode(mode))?.mode ?? null);
  }

  async readFile(path: string, maxBytes: number): Promise<string | null> {
    return readAsClaude(this.q, this.said, path, maxBytes, this.wholeDisk);
  }

  async setEffort(effort: EffortLevel): Promise<void> {
    // The flag settings layer is the session's own, so this doesn't change the user's Claude Code settings.
    await this.q.applyFlagSettings({ effortLevel: effort });
  }

  async setModel(model: string): Promise<void> {
    await this.q.setModel(model);
  }

  async stopTask(taskId: string): Promise<void> {
    await this.q.stopTask(taskId);
  }

  backgroundTask(toolUseId: string): Promise<boolean> {
    return this.q.backgroundTasks(toolUseId);
  }

  stop(): Promise<void> {
    this.stopped = true;
    this.queue.close();
    this.q.close();
    return this.exited;
  }
}

/** A prompt that never comes, for a session that's only asked about itself. */
async function* silent(): AsyncGenerator<never> {
  await new Promise(() => {});
}

/** How much of Claude Code's stderr is kept for an exit error. */
const STDERR_TAIL = 2000;

/** The end of what a process wrote to stderr so far, and a promise for when there's no more to come. */
export interface StderrTail {
  tail: string;
  closed?: Promise<void>;
}

/**
 * Starts Claude Code as the SDK would, but detached into a process group of its own (so what it
 * starts can be told apart from nimis's own processes), and records it with `track`. The SDK only
 * reads stderr from processes it starts itself, so this keeps its tail for the exit error.
 */
export function spawnClaudeCode(options: SpawnOptions, stderr: StderrTail, track?: RunnerHooks["track"]): SpawnedProcess {
  const { command, args, cwd, env, signal } = options;
  const child = spawn(command, args, { cwd, env, signal, stdio: ["pipe", "pipe", "pipe"], detached: true, windowsHide: true });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (text: string) => (stderr.tail = (stderr.tail + text).slice(-STDERR_TAIL)));
  child.stderr.on("error", () => {});
  stderr.closed = new Promise((resolve) => child.stderr.once("close", resolve));
  track?.(child);
  return child;
}

/**
 * The SDK's exit error, with the end of Claude Code's stderr as the SDK adds it to the processes it
 * starts. A process can exit before the last of its stderr has been read, so this waits for that first.
 */
export async function withStderr(error: Error, stderr: StderrTail): Promise<Error> {
  if (!/Claude Code process (exited|terminated)/.test(error.message) || error.message.includes("stderr:")) return error;
  await outputRead(stderr.closed);
  const text = stderr.tail.trim();
  return text ? new Error(`${error.message}. stderr: ${text}`) : error;
}

/** What an SDK tool's handler returns, which an AgentToolResult already is. */
type CallToolResult = Awaited<ReturnType<Parameters<typeof tool>[3]>>;

/** Tools as an in-process MCP server, whose tools Claude Code names `mcp__<server>__<tool>`. */
export function mcpServer(server: ToolServer): McpSdkServerConfigWithInstance {
  const config = createSdkMcpServer({
    name: server.name,
    version: "1.0.0",
    instructions: server.instructions,
    tools: server.tools.map((t) =>
      tool(t.name, t.description, t.shape, (args, extra) => t.run(args, toolCallOf(extra)) as Promise<CallToolResult>, {
        annotations: { readOnlyHint: !!t.readOnly, destructiveHint: !!t.destructive, openWorldHint: !!t.openWorld },
      }),
    ),
  });
  // Otherwise Claude Code moves a call that runs past two minutes to the background, ending the turn
  // before its answer. (Read by the SDK, not in its types.)
  return server.keepInForeground ? ({ ...config, disableAutoBackground: true } as McpSdkServerConfigWithInstance) : config;
}

/** Where Claude Code puts the tool_use id in an MCP tools/call request's _meta. */
const TOOL_USE_ID_META = "claudecode/toolUseId";

/** The call an MCP handler's `extra` (the SDK's RequestHandlerExtra) describes. */
export function toolCallOf(extra: unknown): AgentToolCall {
  const e = (extra ?? {}) as { _meta?: Record<string, unknown>; signal?: unknown };
  const toolUseId = e._meta?.[TOOL_USE_ID_META];
  return { ...(typeof toolUseId === "string" ? { toolUseId } : {}), ...(e.signal instanceof AbortSignal ? { signal: e.signal } : {}) };
}

function toPermissionResult(decision: ApprovalDecision): PermissionResult {
  return decision.allow ? { behavior: "allow", updatedInput: decision.input } : { behavior: "deny", message: decision.message };
}

type MessageContent = SDKUserMessage["message"]["content"];
type ContentBlock = Exclude<MessageContent, string>[number];

/**
 * What nimis sends, with text the user didn't write as plain text: Claude Code reads the @-mentions in
 * any message, and a command it starts with, as the user's own. /compact still runs when it's
 * one: from Nimis's compact action, or typed by the user into another thread's queued message.
 */
export function plainInput(input: AgentInput): AgentInput {
  return {
    ...input,
    ...(!input.fromUser && { text: input.compact ? withoutMentions(input.text) : asPlainText(input.text) }),
    // Quotes the thread's history, notes and work.
    ...(input.preferences && { preferences: withoutMentions(input.preferences) }),
  };
}

/** A message as Claude Code is sent it: its text alone, or its images as image blocks, then its text. */
export function claudeContent(input: AgentInput): MessageContent {
  if (!input.images.length && !input.preferences && !input.origin && !input.sent) return input.text;
  const blocks: ContentBlock[] = input.images.map((image) => ({ type: "image", source: { type: "base64", media_type: image.mediaType as ImageMediaType, data: image.data } }));
  if (input.origin) blocks.push({ type: "text", text: input.origin });
  if (input.sent) blocks.push({ type: "text", text: input.sent });
  if (input.preferences) blocks.push({ type: "text", text: input.preferences });
  if (input.text) blocks.push({ type: "text", text: input.text });
  return blocks;
}
