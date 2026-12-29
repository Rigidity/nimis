// Asks a read-only, in-memory copy of a Claude Code session one question (see ../sideChat.ts).

import { query } from "@anthropic-ai/claude-agent-sdk";
import { resolve, sep } from "node:path";
import { realPath } from "../git";
import { withinFolder } from "../insideFolder";
import type { SideHooks, SideRequest } from "../sideChat";
import { accountEnv } from "../accounts";
import { accountSettings, confirmed } from "./account";
import { liveClaudeEvents } from "./events";
import { spawnClaudeCode, type StderrTail, withStderr } from "./runner";

/** The only tools the copy has. None runs commands, writes or reaches the network. */
const SIDE_TOOLS = ["Read", "Grep", "Glob"];

/** Whether the copy may make this call: one of its own tools, on something inside the folder once links are followed. */
export function sideCallAllowed(cwd: string, tool: string, input: unknown): boolean {
  if (!SIDE_TOOLS.includes(tool)) return false;
  const { file_path, path, pattern } = (input ?? {}) as Record<string, unknown>;
  // Claude Code trims paths, so one with spaces around it isn't the one it looks like.
  const inside = (p: unknown, from = cwd): p is string =>
    typeof p === "string" && p === p.trim() && !p.startsWith("~") && withinFolder(realPath(resolve(from, p)), realPath(cwd));
  if (tool === "Read") return inside(file_path);
  if (path !== undefined && !inside(path)) return false;
  // Only Glob's pattern can lead to another folder. Grep's only filter what's found.
  if (tool === "Grep") return true;
  if (typeof pattern !== "string" || pattern !== pattern.trim() || pattern.startsWith("~") || pattern.includes("..")) return false;
  const literal = pattern.split(/[*?[{]/, 1)[0]!;
  return inside(literal.slice(0, literal.lastIndexOf(sep) + 1), resolve(cwd, path ?? ""));
}

/** The copy's options: what it's started with is what it can do, whatever the thread's mode and the user's rules allow. */
export function sideOptions(request: SideRequest) {
  return {
    cwd: request.cwd,
    // A new session with everything so far, even mid-turn, that's never saved. The original isn't written to.
    resume: request.sessionId,
    forkSession: true,
    persistSession: false,
    model: request.model ?? undefined,
    effort: request.effort,
    systemPrompt: { type: "preset" as const, preset: "claude_code" as const },
    tools: SIDE_TOOLS,
    // Anything that would ask is refused.
    permissionMode: "dontAsk" as const,
    // No MCP servers, project settings, hooks or skills, any of which could act. The user's settings
    // still load, so it signs in the way their threads do.
    mcpServers: {},
    strictMcpConfig: true,
    settingSources: ["user" as const],
    settings: { disableAllHooks: true, disableSkillShellExecution: true, ...accountSettings(request.account) },
    // As every version of Claude Code takes them. Nothing in them is secret.
    settingsDelivery: "argv" as const,
    extraArgs: { "disable-slash-commands": null },
    // The question is sent as plain text.
    verbatimPrompts: true,
    includePartialMessages: true,
    // Runs before every call whatever rules the user has, which can allow a call without asking. It's
    // the SDK's own hook, which disableAllHooks above leaves on.
    hooks: {
      PreToolUse: [{
        hooks: [async (input: { hook_event_name: string; tool_name?: string; tool_input?: unknown }) => {
          if (input.hook_event_name !== "PreToolUse" || sideCallAllowed(request.cwd, input.tool_name ?? "", input.tool_input)) return {};
          return {
            hookSpecificOutput: {
              hookEventName: "PreToolUse" as const,
              permissionDecision: "deny" as const,
              // @prompt Claude side chat restriction
              permissionDecisionReason: "A side chat can only read files in the thread's folder.",
              // @endprompt
            },
          };
        }],
      }],
    },
  };
}

export async function askClaudeSide(request: SideRequest, hooks: SideHooks): Promise<void> {
  const abortController = new AbortController();
  const abort = () => abortController.abort();
  hooks.signal.addEventListener("abort", abort, { once: true });
  const stderr: StderrTail = { tail: "" };
  let exited: Promise<void> = Promise.resolve();
  try {
    const q = confirmed(request.account, request.prompt, (prompt) => query({
      prompt,
      options: {
        ...sideOptions(request),
        abortController,
        spawnClaudeCodeProcess: (options) => spawnClaudeCode({ ...options, env: { ...options.env, ...accountEnv(request.account) } }, stderr, (child) => {
          exited = new Promise((done) => {
            child.once("exit", done);
            // One that couldn't be started never exits. Stopping one that did is an error too, before it has exited.
            if (child.pid === undefined) done();
          });
          hooks.track?.(child);
        }),
      },
    }));
    const events = liveClaudeEvents();
    for await (const message of q) for (const event of events(message)) hooks.onEvent(event);
  } catch (err) {
    throw await withStderr(err instanceof Error ? err : new Error(String(err)), stderr);
  } finally {
    hooks.signal.removeEventListener("abort", abort);
    // Ends the process if it's still there.
    abort();
    await exited;
  }
}
