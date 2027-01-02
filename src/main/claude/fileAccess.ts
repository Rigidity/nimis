// Reads a file for a Claude Code session only if its agent could read it now. Claude Code itself decides, by the same
// rules as its Read tool. What it can't tell counts as no.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Options, Query, SDKControlListPermissionRulesResponse } from "@anthropic-ai/claude-agent-sdk";
import { mayCover } from "../mayCover";

interface Hook {
  event: string;
  /** '' for every tool. */
  matcher: string;
  disabled?: boolean;
  runsInBackground?: boolean;
}

/** What a session last said of itself. Null is what it hasn't said yet. */
export interface SaidOfItself {
  mode: string | null;
  /** Whether any of its plugins had hooks written as code when it named them. It keeps those, whatever becomes of the files. */
  codedHooks: boolean | null;
  /** Whether it runs as an agent of the user's choosing (Claude Code's `agent` setting), even once that's no longer set. */
  asAgent: boolean | null;
}

/** What the SDK's Query has but its type leaves out. */
interface Session extends Pick<Query, "readFile"> {
  getHooksListing(): Promise<{ hooks: Hook[]; policy?: { managedOnly?: boolean; policyUnreadable?: unknown } }>;
  listPermissionRules(): Promise<SDKControlListPermissionRulesResponse>;
  getSettings(): Promise<{ applied?: { outsideFileToolReadsBlocked?: boolean } }>;
}

/** How long a helper gets to start and answer. */
const HELPER_MS = 12_000;

/** Whether a hook could stop a Read. Only running it would tell, so any that can counts. */
const guardsRead = ({ event, matcher, disabled, runsInBackground }: Hook) =>
  event === "PreToolUse" && !disabled && !runsInBackground && mayCover(matcher, ["Read"]);

/** Whether a plugin has hooks written as code, which can stop any tool and which the hooks listing leaves out. Claude Code's own don't count. */
export function hasHooksModule({ path }: { path: string }): boolean {
  if (path === "builtin") return false;
  if (!existsSync(path)) return true;
  const text = (file: string) => (existsSync(join(path, file)) ? readFileSync(join(path, file), "utf8") : "");
  try {
    const manifest = text(".claude-plugin/plugin.json");
    const { hooks } = JSON.parse(manifest || "{}") as { hooks?: unknown };
    const files = ["hooks/hooks.json", ...[hooks].flat().filter((file) => typeof file === "string")];
    return [manifest, ...files.map(text)].some((found) => found.includes('"modules"'));
  } catch {
    return true;
  }
}

/** The rules that deny Read or ask first, each as one string. One about the whole tool has no path. */
function readLimits({ state }: SDKControlListPermissionRulesResponse): { whole: boolean; rules: string[] } {
  const limits = state.rules.flatMap(({ behavior, source, rule, notInEffect }) => {
    const [, tool, about] = /^([^(]*)(\(.*)?$/s.exec(rule)!;
    const named = new RegExp(`^${tool!.split("*").map((part) => part.replace(/[^\w]/g, "\\$&")).join(".*")}$`).test("Read");
    return behavior !== "allow" && named && !notInEffect ? [{ whole: !about, text: `${behavior} ${source} ${rule}` }] : [];
  });
  return { whole: limits.some((l) => l.whole), rules: limits.map((l) => l.text) };
}

/** The start of the file as base64, up to `maxBytes`, or null. `whole` starts a helper in a folder (see wholeDisk). */
export async function readAsClaude(q: Query, said: Readonly<SaidOfItself>, path: string, maxBytes: number, whole: (cwd: string) => Query): Promise<string | null> {
  const session = q as unknown as Session;
  if (said.codedHooks !== false) return null;
  // Such an agent can have hooks and tools of its own, which the lists leave out.
  if (said.asAgent !== false) return null;
  const [{ hooks, policy }, listed] = await Promise.all([session.getHooksListing(), session.listPermissionRules()]);
  // An administrator's hooks are left out of the list when only those may run.
  if (!policy || policy.managedOnly || policy.policyUnreadable) return null;
  // readFile goes only by rules about paths.
  const limits = readLimits(listed);
  if (hooks.some(guardsRead) || limits.whole || listed.state.withheld) return null;
  const read = async (from: Pick<Query, "readFile">) => {
    const file = await from.readFile(path, { encoding: "base64", maxBytes });
    return file?.encoding === "base64" ? file.contents : null;
  };
  const data = await read(session);
  const bypass = () => said.mode === "bypassPermissions";
  // Outside the session's folders it says no even in bypass, where Read goes anywhere that no rule or setting forbids.
  if (data !== null || !bypass() || (await session.getSettings()).applied?.outsideFileToolReadsBlocked !== false) return data;
  // The folder the session's rules go by, which its agent can change by entering a worktree.
  const helper = whole(listed.state.originalCwd);
  const late = setTimeout(() => helper.close(), HELPER_MS);
  try {
    const known = readLimits(await (helper as unknown as Session).listPermissionRules()).rules;
    if (!limits.rules.every((rule) => known.includes(rule))) return null;
    const outside = await read(helper);
    return bypass() ? outside : null;
  } finally {
    clearTimeout(late);
    helper.close();
  }
}

/**
 * A session for that one question: its folders are the whole disk, so only the permission rules can say no. Those include the project's, so unlike
 * Nimis's other helpers it loads every settings source. It's sent no prompt, and runs no hooks, servers or tools.
 */
export const wholeDisk = (options: Pick<Options, "cwd" | "settings" | "spawnClaudeCodeProcess">): Options => ({
  ...options,
  additionalDirectories: ["/"],
  permissionMode: "dontAsk",
  tools: ["Read"],
  mcpServers: {},
  strictMcpConfig: true,
  persistSession: false,
  settings: { disableAllHooks: true, disableSkillShellExecution: true, ...(options.settings as object | undefined) },
  settingsDelivery: "argv",
  extraArgs: { "disable-slash-commands": null },
});
